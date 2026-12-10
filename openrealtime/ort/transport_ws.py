"""WebSocket transport: ``GET /v1/realtime?model=...`` (OpenAI Realtime WS protocol).

Audio in: ``input_audio_buffer.append`` with base64 pcm16 24 kHz (or G.711 when the session format
says so). Audio out: ``response.output_audio.delta`` (base64), sent at most ``ws_audio_lead_ms``
ahead of a virtual playout clock (real time from the first delta), so the server knows how much
the client has played when the user barges in and captions can be paced to the voice.
"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import time

import numpy as np
from aiohttp import WSMsgType, web

from . import events as E
from .audio import Resampler, float32_to_pcm16_bytes
from .session import OUT_SR, AudioOutput, Session, _g711_encode

log = logging.getLogger("ort.ws")

PIECE = OUT_SR // 10   # 100 ms per output_audio.delta
# Events waiting to be written to one client. Audio is paced to real time, so this only grows when the
# client has stopped reading; such a connection is dropped instead of buffering without limit.
OUT_QUEUE_MAX = 5000
SIDEBAND_MAX = 4           # control sockets (?call_id=) attached to one WebRTC call
KILL_FLUSH_S = 2.0         # a final `error` event gets this long to be written before the socket is closed


class WSAudioOutput(AudioOutput):
    kind = "websocket"

    def __init__(self, lead_ms: int = 600, format_getter=None):
        super().__init__()
        self.lead = lead_ms / 1000.0
        self.format_getter = format_getter or (lambda: {"type": "audio/pcm", "rate": 24000})
        self._clock_end = 0.0
        self._task: asyncio.Task | None = None
        self._down: dict[str, Resampler] = {}

    def start(self) -> None:
        self._task = asyncio.get_running_loop().create_task(self._run())
        self._task.add_done_callback(self._run_done)

    @staticmethod
    def _run_done(t: asyncio.Task) -> None:
        # Without this a crash here is silent: no more audio goes out and responses wait for playback forever.
        if not t.cancelled() and t.exception() is not None:
            log.error("websocket audio sender crashed", exc_info=t.exception())

    def _on_clear(self, hit) -> None:
        # The playout clock now ends where the audio still queued (other responses) ends.
        self._clock_end = max([time.monotonic()] + [it.play_end() for it in self.order])
        self.wakeup.set()

    def _encode(self, it, pcm: np.ndarray) -> str:
        fmt = self.format_getter() or {}
        ftype = fmt.get("type", "audio/pcm")
        if ftype in ("audio/pcmu", "audio/pcma"):
            rs = self._down.setdefault(it.item_id, Resampler(OUT_SR, 8000))
            return base64.b64encode(_g711_encode(rs.process(pcm), ftype == "audio/pcmu")).decode("ascii")
        return base64.b64encode(float32_to_pcm16_bytes(pcm)).decode("ascii")

    def _item_done(self, it) -> None:
        self._down.pop(it.item_id, None)

    async def _run(self) -> None:
        while True:
            it = self._head()
            if it is None:
                self.wakeup.clear()
                if self._head() is None:
                    await self.wakeup.wait()
                continue
            now = time.monotonic()
            ahead = self._clock_end - now
            if ahead > self.lead:
                self.wakeup.clear()
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(self.wakeup.wait(), ahead - self.lead)
                continue
            pcm = self._take(it, PIECE)
            if pcm.size == 0:
                continue
            play_start = max(now, self._clock_end)
            self._clock_end = play_start + pcm.size / OUT_SR
            data = self._encode(it, pcm)
            self._mark(it, pcm, play_start)
            if self.emit is not None:
                self.emit(E.server_event("response.output_audio.delta", response_id=it.response_id, item_id=it.item_id,
                                         output_index=it.output_index, content_index=it.content_index, delta=data))

    async def close(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(BaseException):
                await self._task


def _subprotocol_key(request: web.Request) -> str | None:
    for p in request.headers.get("Sec-WebSocket-Protocol", "").split(","):
        p = p.strip()
        if p.startswith("openai-insecure-api-key."):
            return p[len("openai-insecure-api-key."):]
    return None


async def handle_ws(request: web.Request) -> web.StreamResponse:
    """aiohttp handler for GET /v1/realtime."""
    app = request.app
    from .server import STATE
    state = app[STATE]
    key = state.bearer(request) or _subprotocol_key(request) or request.query.get("api_key")
    ok, token, err = state.authorize(key)
    if not ok:
        return web.json_response({"error": {"type": "invalid_request_error", "code": "invalid_api_key", "message": err}}, status=401)

    call_id = request.query.get("call_id")
    offered = [p.strip() for p in request.headers.get("Sec-WebSocket-Protocol", "").split(",") if p.strip()]
    protocols = tuple(p for p in offered if p in ("realtime", "openai-beta.realtime-v1")) or ("realtime",)
    # Frames up to 4x the event limit are read so an oversized event gets an `error` instead of a close.
    ws = web.WebSocketResponse(protocols=protocols, max_msg_size=4 * state.cfg.max_event_bytes,
                               heartbeat=state.cfg.ws_heartbeat_s, compress=False)
    await ws.prepare(request)

    out_q: asyncio.Queue = asyncio.Queue()
    handler_task = asyncio.current_task()
    stalled = False

    def listener(ev: dict) -> None:
        nonlocal stalled
        if stalled:
            return
        if out_q.qsize() >= OUT_QUEUE_MAX:
            stalled = True
            log.warning("websocket client is not reading (%d events queued): dropping the connection", out_q.qsize())
            if handler_task is not None:
                handler_task.cancel()      # same teardown as a vanished client (see the finally below)
            return
        out_q.put_nowait(ev)

    async def sender() -> None:
        while True:
            ev = await out_q.get()
            if ev is None:
                return
            try:
                await ws.send_str(json.dumps(ev, ensure_ascii=False, separators=(",", ":")))
            except (ConnectionResetError, RuntimeError):
                return
            except Exception:   # one unserialisable event must not stop everything after it
                log.exception("could not send %s", ev.get("type") if isinstance(ev, dict) else type(ev).__name__)

    send_task = asyncio.get_running_loop().create_task(sender())

    async def refuse(ev: dict) -> web.StreamResponse:
        with contextlib.suppress(Exception):
            await ws.send_str(json.dumps(ev))
            await ws.close()
        send_task.cancel()
        return ws

    async def kill(code: str, message: str, ws_code: int = 1000, **_kw) -> None:
        """Server-side end (lifetime, idle, replaced): a final `error` event, then a close frame.
        The reader loop below sees the close and tears the session down; a peer that takes neither
        (half-dead connection) is cut off."""
        nonlocal stalled
        try:
            if not stalled:
                out_q.put_nowait(E.error_event(code, message))
            stalled = True                      # nothing after the final event
            out_q.put_nowait(None)
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(asyncio.shield(send_task), KILL_FLUSH_S)
            await asyncio.wait_for(ws.close(code=ws_code, message=code.encode()), 3)
        except Exception:
            pass
        finally:
            if handler_task is not None and not handler_task.done():
                await asyncio.sleep(0.2)        # normally the reader loop has ended by itself by now
                if not handler_task.done():
                    handler_task.cancel()

    owned = True
    slot = None
    session: Session | None = None
    try:
        if call_id:
            # Sideband control channel for an existing WebRTC call.
            sess = state.calls.get(call_id)
            if sess is None:
                return await refuse(E.error_event("call_not_found", f"No call with id '{call_id}'"))
            if len(sess.session.listeners) > SIDEBAND_MAX:      # the call's own data channel is one listener
                return await refuse(E.error_event("session_limit_reached", "Too many control connections for this call",
                                                  type_="server_error"))
            session = sess.session
            owned = False
            session.add_listener(listener)
            listener(E.server_event("session.created", session=session.public_session()))
        else:
            from .server import client_ip
            slot, refused = state.admit(token, client_ip(request))
            if slot is None:
                return await refuse(E.error_event(refused[1], refused[2], type_="server_error"))
            model = request.query.get("model")
            try:
                session = state.new_session(token, model, transport="websocket", output_factory=lambda s: WSAudioOutput(
                    state.cfg.ws_audio_lead_ms, lambda: s.config["audio"]["output"].get("format")))
            except Exception as e:   # engine failed to load, bad model name, ...: answer and leave nothing behind
                log.exception("could not create the session")
                cfg_err = isinstance(e, E.SessionConfigError)
                return await refuse(E.error_event(
                    e.code if cfg_err else "server_error", str(e) if cfg_err else "Could not create the session.",
                    type_="invalid_request_error" if cfg_err else "server_error"))
            state.bind(slot, session, kill)
            session.add_listener(listener)
            session.output.start()
            session.start()

        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                ev, err = E.parse_client_event(msg.data, state.cfg.max_event_bytes)
                if err is not None:
                    listener(err)
                    continue
                await session.handle(ev)
            elif msg.type == WSMsgType.BINARY:
                # Non-standard convenience: raw pcm16 frames as binary messages.
                if len(msg.data) > state.cfg.max_event_bytes:
                    listener(E.error_event("event_too_large", f"Binary frame of {len(msg.data)} bytes is too large."))
                    continue
                session.append_input(msg.data, session.config["audio"]["input"].get("format"))
                await session.throttle_input()
            elif msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                break
    finally:
        # Every way out (client closed, vanished, cancelled, killed, start-up failure) ends here: the
        # slot is free again and the session is torn down.
        state.release(slot)
        out_q.put_nowait(None)
        try:
            if session is not None:
                session.remove_listener(listener)
                if owned:
                    state.untrack(session)
                    # Shielded so a cancelled handler (client vanished) still tears the session down fully.
                    await asyncio.shield(session.close())
        finally:
            send_task.cancel()
            with contextlib.suppress(BaseException):
                await send_task
    return ws
