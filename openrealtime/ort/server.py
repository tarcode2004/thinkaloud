"""aiohttp app: OpenAI-Realtime-compatible HTTP surface.

  POST /v1/realtime/client_secrets   mint an ephemeral key (ek_...) bound to a session config
  POST /v1/realtime/sessions         beta-shaped variant ({client_secret:{value, expires_at}, ...session})
  POST /v1/realtime/calls            WebRTC: SDP offer (application/sdp, or multipart sdp+session) → answer
  POST /v1/realtime/calls/{id}/hangup
  GET  /v1/realtime                  WebSocket (?model=, or ?call_id= sideband for a WebRTC call)
  GET  /health                       liveness + counters
  GET  /                             playground (ort/static)
"""
from __future__ import annotations

import asyncio
import contextlib
import copy
import hmac
import ipaddress
import json
import logging
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable

from aiohttp import web

from . import events as E
from . import noise
from .config import Config
from .session import LIMIT_COUNTERS, SCHED, Engine, NullOutput, Session

log = logging.getLogger("ort.server")

STATE: web.AppKey["ServerState"] = web.AppKey("ort_state")
CORS_HEADERS = "Authorization, Content-Type, OpenAI-Beta, OpenAI-Organization, OpenAI-Project, X-Requested-With"


OWNER_HEADER = "X-ORT-Owner"     # optional, on the minting endpoints: keys of one owner share the per-token cap


def client_ip(request: web.Request) -> str | None:
    """The address a session is counted under, or None when it cannot be known.

    X-Forwarded-For is client-controlled, so it is only read when the TCP peer is loopback or
    private (a tunnel / reverse proxy next to this server), and only its last entry: that is the one
    the proxy itself appended, whatever the client put before it. A loopback peer without the header
    (local tools, tests, a proxy that does not forward addresses) is unknown and not limited.
    IPv6 clients are counted per /64."""
    def parse(v: str | None):
        try:
            ip = ipaddress.ip_address((v or "").strip().strip("[]"))
        except ValueError:
            return None
        return getattr(ip, "ipv4_mapped", None) or ip

    peer = parse(request.remote)
    if peer is None:
        return None
    ip = peer
    if peer.is_loopback or peer.is_private:
        fwd = ",".join(request.headers.getall("X-Forwarded-For", [])).split(",")
        last = parse(fwd[-1]) if fwd and fwd[-1].strip() else None
        if last is not None:
            ip = last
        elif peer.is_loopback:
            return None
    if ip.version == 6:
        return str(ipaddress.ip_network(f"{ip}/64", strict=False).network_address) + "/64"
    return str(ip)


@dataclass(eq=False)
class Slot:
    """One admitted session: a reservation while it is being set up, then bound to its Session."""
    group: str | None                 # per-token cap key (None: opened with the API key, not capped)
    ip: str | None
    opened: float
    session: Session | None = None
    kill: Callable[[str, str], Awaitable[None]] | None = None


class ServerState:
    def __init__(self, cfg: Config, engine: Engine | None, clock: Callable[[], float] | None = None):
        self.cfg = cfg
        self._engine = engine
        self.clock: Callable[[], float] = clock or time.monotonic   # lifetime / idle (injectable in tests)
        self.tokens: dict[str, dict] = {}
        self.calls: dict[str, object] = {}
        self.slots: dict[Session, Slot] = {}
        self._pending: list[Slot] = []     # admitted, session not created yet (WebRTC offers being negotiated)
        self._kills: set[asyncio.Task] = set()
        self.started = time.time()
        self.counters = {"sessions_total": 0, "tokens_minted": 0, "calls_total": 0,
                         "sessions_rejected_capacity": 0, "sessions_rejected_ip": 0, "sessions_rejected_token": 0,
                         "sessions_replaced": 0, "sessions_expired": 0, "sessions_idle_closed": 0,
                         "tokens_rejected": 0}

    @property
    def sessions(self):
        """The live sessions (each holds one slot)."""
        return self.slots.keys()

    @property
    def _reserved(self) -> int:
        return len(self._pending)

    @property
    def engine(self) -> Engine:
        if self._engine is None:
            from .session import load_engine
            self._engine = load_engine(self.cfg)
        return self._engine

    # --- auth
    @staticmethod
    def bearer(request: web.Request) -> str | None:
        h = request.headers.get("Authorization", "")
        if h.lower().startswith("bearer "):
            return h[7:].strip() or None
        return None

    def authorize(self, key: str | None, *, allow_ephemeral: bool = True) -> tuple[bool, dict | None, str]:
        """(ok, token record or None, error message)."""
        self._expire_tokens()
        if key and key.startswith("ek_") and allow_ephemeral:
            rec = self.tokens.get(key)
            if rec is None:
                return False, None, "Invalid or expired ephemeral key."
            return True, rec, ""
        if self.cfg.api_key:
            # constant-time: the endpoint is reachable from the internet (bytes: non-ASCII keys must not raise)
            if not hmac.compare_digest((key or "").encode("utf-8", "replace"), self.cfg.api_key.encode("utf-8")):
                return False, None, "Incorrect API key provided."
        return True, None, ""

    def _expire_tokens(self) -> None:
        now = time.time()
        for k in [k for k, v in self.tokens.items() if v["expires_at"] < now]:
            del self.tokens[k]

    def mint(self, cfg: dict, ttl: int, owner: str | None = None) -> tuple[str, int] | None:
        """Store a new ephemeral key bound to `cfg`. None when the store is full of unexpired keys:
        refusing new ones (rather than dropping the oldest) keeps keys already handed out working."""
        self._expire_tokens()
        if len(self.tokens) >= max(1, int(self.cfg.max_tokens)):
            self.counters["tokens_rejected"] += 1
            return None
        now = int(time.time())
        value = E.new_id("ek", 32)
        cfg["expires_at"] = now + ttl
        self.tokens[value] = {"session": cfg, "expires_at": now + ttl, "created_at": now,
                              "group": f"o:{owner}" if owner else f"t:{value}"}
        self.counters["tokens_minted"] += 1
        return value, now + ttl

    # --- sessions
    def build_session_config(self, patch: dict | None, model: str | None) -> dict:
        req_model = model or (patch or {}).get("model")
        if req_model is not None and not isinstance(req_model, str):
            raise E._bad_type("session.model", "a string", req_model)
        name, _ = self.cfg.resolve_model(req_model)
        p = dict(patch or {})
        p.pop("model", None)
        return E.new_session(name, p)

    def new_session(self, token: dict | None, model: str | None, *, transport: str, output_factory=None,
                    patch: dict | None = None) -> Session:
        if token is not None:
            cfg = copy.deepcopy(token["session"])
            cfg["id"] = E.new_id("sess")
            if patch:
                E.apply_session_patch(cfg, patch)
        else:
            cfg = self.build_session_config(patch, model)
        s = Session(self.engine, self.cfg, cfg, transport=transport, clock=self.clock)
        if output_factory is not None:
            s.attach_output(output_factory(s))
        self.counters["sessions_total"] += 1
        return s

    def at_capacity(self) -> bool:
        return len(self.slots) + len(self._pending) >= self.cfg.max_sessions

    @staticmethod
    def _group(token: dict | None) -> str | None:
        if token is None:
            return None
        return token.get("group") or f"t:{id(token)}"

    def admit(self, token: dict | None, ip: str | None = None) -> tuple[Slot | None, tuple[int, str, str] | None]:
        """Admission for one new session: (slot, None) or (None, (http status, code, message)).

        Synchronous, so check and reservation cannot interleave with another admission. The slot must
        be given back with `release()` on every path (`bind()` ties it to the session first).

        Per token (or owner): at the cap, the *oldest* session of that token is closed to make room.
        A client that reconnects usually still has its previous connection half-open on this side (the
        heartbeat has not noticed yet); refusing the new one would lock that client out, and closing
        its own oldest session costs nobody else anything. Whatever happens, one token holds at most
        `max_sessions_per_token` slots."""
        cfg = self.cfg
        group = self._group(token)
        cap = int(cfg.max_sessions_per_token or 0)
        if group is not None and cap > 0:
            live = sorted((sl for sl in self.slots.values() if sl.group == group), key=lambda sl: sl.opened)
            pending = sum(1 for sl in self._pending if sl.group == group)
            while live and len(live) + pending >= cap:
                old = live.pop(0)
                self.counters["sessions_replaced"] += 1
                self.kill(old.session, "session_replaced",
                          "This session was closed because the same key opened a newer one.", ws_code=1008)
            if pending >= cap:      # only connections still being negotiated: nothing to evict
                self.counters["sessions_rejected_token"] += 1
                return None, (429, "session_limit_reached", "Too many concurrent sessions for this key")
        ipcap = int(cfg.max_sessions_per_ip or 0)
        if ip is not None and ipcap > 0:
            n = sum(1 for sl in list(self.slots.values()) + self._pending if sl.ip == ip)
            if n >= ipcap:
                self.counters["sessions_rejected_ip"] += 1
                return None, (429, "session_limit_reached", "Too many concurrent sessions from this address")
        if self.at_capacity():
            self.counters["sessions_rejected_capacity"] += 1
            return None, (503, "session_limit_reached", "Too many concurrent sessions")
        slot = Slot(group, ip, self.clock())
        self._pending.append(slot)
        return slot, None

    def bind(self, slot: Slot, s: Session, kill: Callable[..., Awaitable[None]]) -> None:
        """The admitted session exists: it now holds the slot until `untrack()`."""
        self.release(slot)
        slot.session, slot.kill = s, kill
        self.slots[s] = slot

    def release(self, slot: Slot | None) -> None:
        """Give back a reservation that was not bound (idempotent)."""
        if slot is not None:
            with contextlib.suppress(ValueError):
                self._pending.remove(slot)

    def untrack(self, s: Session) -> None:
        self.slots.pop(s, None)

    def kill(self, s: Session, code: str, message: str, **kw) -> asyncio.Task | None:
        """Free a session's slot now and close it in the background: an `error` event with `code`
        on its event channel, then the transport is closed."""
        slot = self.slots.pop(s, None)
        if slot is None or slot.kill is None:
            return None
        log.info("closing session %s: %s", s.id, code)

        async def run() -> None:
            try:
                await asyncio.wait_for(slot.kill(code, message, **kw), 15)
            except Exception:
                log.warning("closing session %s (%s) failed", s.id, code, exc_info=True)
            finally:
                if not s.closed:               # the transport could not: never leave the session running
                    with contextlib.suppress(Exception):
                        await s.close()

        t = asyncio.get_running_loop().create_task(run())
        self._kills.add(t)
        t.add_done_callback(self._kills.discard)
        return t

    def reap(self) -> list[asyncio.Task]:
        """Close sessions past their lifetime and idle ones (see Session.idle_s)."""
        life = float(self.cfg.max_session_s or 0)
        idle = float(self.cfg.session_idle_timeout_s or 0)
        out = []
        for s in list(self.slots):
            t = None
            if life > 0 and s.age_s() >= life:
                self.counters["sessions_expired"] += 1
                t = self.kill(s, "session_expired", f"Your session hit the maximum duration of {life / 60:g} minutes.")
            elif idle > 0 and s.idle_s() >= idle:
                self.counters["sessions_idle_closed"] += 1
                t = self.kill(s, "session_idle_timeout", f"The session was closed after {idle / 60:g} minutes without activity.")
            if t is not None:
                out.append(t)
        return out

    async def reaper(self) -> None:
        while True:
            await asyncio.sleep(max(0.01, float(self.cfg.reap_interval_s)))
            try:
                self.reap()
            except Exception:  # pragma: no cover - the watchdog itself must survive
                log.exception("session reaper failed")


def _err(status: int, message: str, code: str | None = None, type_: str = "invalid_request_error", param=None):
    return web.json_response({"error": {"message": message, "type": type_, "code": code, "param": param}}, status=status)


@web.middleware
async def cors_mw(request: web.Request, handler):
    state: ServerState = request.app[STATE]
    origin = request.headers.get("Origin")
    allowed = "*" in state.cfg.cors_origins or (origin and origin in state.cfg.cors_origins)
    if request.method == "OPTIONS" and request.headers.get("Access-Control-Request-Method"):
        resp = web.Response(status=204)
    else:
        try:
            resp = await handler(request)
        except web.HTTPException as e:
            resp = e
    if allowed and origin and not getattr(resp, "prepared", False):
        resp.headers["Access-Control-Allow-Origin"] = origin if "*" not in state.cfg.cors_origins else "*"
        resp.headers["Access-Control-Allow-Headers"] = request.headers.get("Access-Control-Request-Headers", CORS_HEADERS)
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS"
        resp.headers["Access-Control-Expose-Headers"] = "Location"
        resp.headers["Access-Control-Max-Age"] = "600"
        if "*" not in state.cfg.cors_origins:
            resp.headers["Vary"] = "Origin"
    if isinstance(resp, web.HTTPException) and not getattr(resp, "prepared", False) and resp.status >= 400:
        raise resp
    return resp


def _too_large(request: web.Request) -> web.HTTPException:
    limit = request.app[STATE].cfg.max_http_body_bytes
    return web.HTTPRequestEntityTooLarge(
        max_size=limit, actual_size=request.content_length or 0, content_type="application/json",
        text=json.dumps({"error": {"message": f"Request body too large (maximum {limit} bytes).",
                                   "type": "invalid_request_error", "code": "request_too_large", "param": None}}))


async def _json_body(request: web.Request) -> dict:
    if not request.can_read_body:
        return {}
    try:
        b = await request.json()      # bounded by the app's client_max_size (cfg.max_http_body_bytes)
    except web.HTTPRequestEntityTooLarge:
        raise _too_large(request)
    except (ValueError, RecursionError):
        raise web.HTTPBadRequest(text=json.dumps({"error": {"message": "Invalid JSON body", "type": "invalid_request_error",
                                                            "code": "invalid_json", "param": None}}), content_type="application/json")
    return b if isinstance(b, dict) else {}


async def client_secrets(request: web.Request) -> web.Response:
    state: ServerState = request.app[STATE]
    ok, _, err = state.authorize(state.bearer(request), allow_ephemeral=False)
    if not ok:
        return _err(401, err, "invalid_api_key")
    body = await _json_body(request)
    patch = body.get("session") if isinstance(body.get("session"), dict) else {}
    try:
        cfg = state.build_session_config(patch, patch.get("model"))
    except E.SessionConfigError as e:
        return _err(400, str(e), e.code, param=e.param)
    ttl = state.cfg.token_ttl_s
    ea = body.get("expires_after")
    if isinstance(ea, dict) and E._is_num(ea.get("seconds")):
        ttl = max(10, min(7200, int(ea["seconds"])))
    minted = state.mint(cfg, ttl, _owner(request))
    if minted is None:
        return _token_limit()
    value, exp = minted
    return web.json_response({"value": value, "expires_at": exp, "session": cfg})


def _owner(request: web.Request) -> str | None:
    """Who a key is minted for (opaque, optional). All keys of one owner share the per-token session cap."""
    o = (request.headers.get(OWNER_HEADER) or "").strip()
    return o[:128] or None


def _token_limit() -> web.Response:
    return _err(429, "Too many unexpired ephemeral keys. Try again later.", "token_limit_reached", "server_error")


async def legacy_sessions(request: web.Request) -> web.Response:
    """Beta: POST /v1/realtime/sessions → session object + client_secret."""
    state: ServerState = request.app[STATE]
    ok, _, err = state.authorize(state.bearer(request), allow_ephemeral=False)
    if not ok:
        return _err(401, err, "invalid_api_key")
    body = await _json_body(request)
    try:
        cfg = state.build_session_config(body, body.get("model"))
    except E.SessionConfigError as e:
        return _err(400, str(e), e.code, param=e.param)
    minted = state.mint(cfg, state.cfg.token_ttl_s, _owner(request))
    if minted is None:
        return _token_limit()
    value, exp = minted
    return web.json_response({**cfg, "client_secret": {"value": value, "expires_at": exp}})


async def calls(request: web.Request) -> web.Response:
    from .transport_webrtc import create_call
    state: ServerState = request.app[STATE]
    ok, token, err = state.authorize(state.bearer(request))
    if not ok:
        return _err(401, err, "invalid_api_key")
    # The slot is held across the awaits of the SDP negotiation (no over-admission) and handed to the
    # call once it exists; on every other path it is given back here.
    slot, refused = state.admit(token, client_ip(request))
    if slot is None:
        status, code, message = refused
        return _err(status, message, code, "server_error")
    try:
        return await _calls(request, state, token, slot)
    finally:
        state.release(slot)


async def _calls(request: web.Request, state: ServerState, token, slot: Slot) -> web.Response:
    try:
        return await _calls_body(request, state, token, slot)
    except web.HTTPRequestEntityTooLarge:
        raise _too_large(request)


async def _calls_body(request: web.Request, state: ServerState, token, slot: Slot) -> web.Response:
    from .transport_webrtc import create_call
    ctype = request.content_type or ""
    patch = None
    if ctype.startswith("multipart/"):
        form = await request.post()
        sdp = form.get("sdp")
        if hasattr(sdp, "file"):
            sdp = sdp.file.read().decode()
        sess = form.get("session")
        if hasattr(sess, "file"):
            sess = sess.file.read().decode()
        if sess:
            try:
                patch = json.loads(sess)
            except (ValueError, RecursionError):
                return _err(400, "Invalid 'session' JSON", "invalid_json")
            if not isinstance(patch, dict):
                return _err(400, "Invalid type for 'session': expected an object.", "invalid_type", param="session")
    else:
        sdp = await request.text()
    if not sdp or "v=0" not in sdp:
        return _err(400, "Expected an SDP offer body", "invalid_offer")
    try:
        # The multipart `session` configures a call opened with a raw API key (an ephemeral key already
        # carries its session). It is applied before the session starts, so session.created shows it.
        call = await create_call(state, sdp, token, request.query.get("model") or (patch or {}).get("model"),
                                 patch=patch if token is None else None, slot=slot)
    except E.SessionConfigError as e:
        return _err(400, str(e), e.code, param=e.param)
    except Exception:
        log.exception("SDP negotiation failed")
        return _err(400, "SDP negotiation failed: the offer could not be processed.", "invalid_offer")
    state.counters["calls_total"] += 1
    return web.Response(status=201, text=call.pc.localDescription.sdp, content_type="application/sdp",
                        headers={"Location": f"/v1/realtime/calls/{call.id}"})


async def hangup(request: web.Request) -> web.Response:
    state: ServerState = request.app[STATE]
    ok, _, err = state.authorize(state.bearer(request))
    if not ok:
        return _err(401, err, "invalid_api_key")
    call = state.calls.get(request.match_info["call_id"])
    if call is None:
        return _err(404, "Call not found", "call_not_found")
    await call.close()
    return web.Response(status=200)


async def health(request: web.Request) -> web.Response:
    state: ServerState = request.app[STATE]
    eng = state._engine
    return web.json_response({
        "ok": True, "uptime_s": round(time.time() - state.started, 1), "sessions": len(state.sessions),
        "calls": len(state.calls), "engine": getattr(eng, "name", None) if eng else "not_loaded",
        "llm": state.cfg.llm, **state.counters, **LIMIT_COUNTERS, "tokens": len(state.tokens),
        "limits": {"max_sessions": state.cfg.max_sessions, "max_sessions_per_token": state.cfg.max_sessions_per_token,
                   "max_sessions_per_ip": state.cfg.max_sessions_per_ip, "max_session_s": state.cfg.max_session_s,
                   "session_idle_timeout_s": state.cfg.session_idle_timeout_s},
        "scheduler": SCHED.snapshot(),
        # background noise / bystanders: what was filtered (see ort/noise.py), next to "turns" for scale
        "noise": noise.snapshot(),
    })


async def index(request: web.Request) -> web.StreamResponse:
    state: ServerState = request.app[STATE]
    p = Path(state.cfg.static_dir) / "index.html"
    if p.is_file():
        return web.FileResponse(p)
    return web.Response(text="OpenRealtime server. See /health.", content_type="text/plain")


def create_app(cfg: Config | None = None, engine: Engine | None = None, *, warmup: bool = False) -> web.Application:
    from .transport_ws import handle_ws
    cfg = cfg or Config.from_env()
    # HTTP bodies here are a session config or an SDP offer: small. (WebSocket frames have their own limit.)
    app = web.Application(middlewares=[cors_mw], client_max_size=cfg.max_http_body_bytes)
    state = ServerState(cfg, engine)
    app[STATE] = state
    app.router.add_post("/v1/realtime/client_secrets", client_secrets)
    app.router.add_post("/v1/realtime/sessions", legacy_sessions)
    app.router.add_post("/v1/realtime/calls", calls)
    app.router.add_post("/v1/realtime/calls/{call_id}/hangup", hangup)
    app.router.add_get("/v1/realtime", handle_ws)
    app.router.add_get("/health", health)
    app.router.add_get("/", index)
    sd = Path(cfg.static_dir)
    if sd.is_dir():
        app.router.add_static("/static/", sd, show_index=False)

    async def _startup(app):
        state._reaper = asyncio.get_running_loop().create_task(state.reaper())
        if warmup:
            loop = asyncio.get_running_loop()
            t0 = time.time()
            eng = state.engine
            await loop.run_in_executor(None, eng.warmup)
            log.info("engine warm in %.1fs", time.time() - t0)
            w = getattr(eng.llm, "warmup", None)
            if callable(w):
                try:
                    r = w()
                    if asyncio.iscoroutine(r):
                        await r
                except Exception:  # pragma: no cover
                    log.warning("LLM warmup failed", exc_info=True)

    async def _cleanup(app):
        reaper = getattr(state, "_reaper", None)
        if reaper is not None:
            reaper.cancel()
        for t in list(state._kills):
            t.cancel()
        for call in list(state.calls.values()):
            await call.close()
        for s in list(state.sessions):
            await s.close()
        close = getattr(state._engine.llm if state._engine else None, "aclose", None)
        if callable(close):
            try:
                await close()
            except Exception:  # pragma: no cover
                pass

    app.on_startup.append(_startup)
    app.on_cleanup.append(_cleanup)
    return app
