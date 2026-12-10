"""Limits for keys that reach untrusted clients: sessions per key / owner / address, session
lifetime and idle timeout, LLM spend per session, the size of instructions / tools / HTTP bodies,
the ephemeral-key store, regular expressions in client tool schemas, and what a failed response
tells the client. Offline: fakes only; time is an injected clock or a sub-second configured timeout."""
import asyncio
import json
import logging
import os
import sys
import time
from unittest import mock

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ["OPENREALTIME_LLM"] = "mock"

from aiohttp.test_utils import make_mocked_request  # noqa: E402

from fakes import RT, FakeLLM, make_config, make_engine, running_app, silence, wait_until  # noqa: E402
from ort import events as E  # noqa: E402
from ort.llm import LLMEvent  # noqa: E402
from ort.llm.harness import schema_errors, strip_regex_keywords  # noqa: E402
from ort.server import STATE, ServerState, client_ip  # noqa: E402
from ort.session import IN_SR, Session  # noqa: E402

pytestmark = pytest.mark.asyncio

MANUAL = {"type": "session.update", "session": {"type": "realtime", "output_modalities": ["text"],
                                                "audio": {"input": {"turn_detection": None}}}}


class Clock:
    def __init__(self, t: float = 1000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t


async def mint(client, owner=None, **body):
    r = await client.post("/v1/realtime/client_secrets", json={"session": {"type": "realtime"}, **body},
                          headers={"X-ORT-Owner": owner} if owner else {})
    assert r.status == 200, await r.text()
    return (await r.json())["value"]


async def ws(client, token=None, **headers):
    h = dict(headers)
    if token:
        h["Authorization"] = f"Bearer {token}"
    return await RT.connect(client, headers=h)


async def closed(rt: RT) -> bool:
    return await wait_until(lambda: rt.ws.closed)


def errors(rt: RT) -> list[str]:
    return [e["error"]["code"] for e in rt.of("error")]


# ------------------------------------------------------------------ sessions per key


async def test_a_key_over_its_cap_replaces_its_own_oldest_session():
    async with running_app() as client:                       # max_sessions_per_token = 2 by default
        state = client.app[STATE]
        tok = await mint(client)
        a = await ws(client, tok)
        sa = (await a.wait_for("session.created"))["session"]["id"]
        b = await ws(client, tok)
        await b.wait_for("session.created")
        c = await ws(client, tok)                             # third: the oldest (a) goes, not the new one
        await c.wait_for("session.created")
        err = await a.wait_for("error")
        assert err["error"]["code"] == "session_replaced"
        assert await closed(a) and a.ws.close_code == 1008
        assert await wait_until(lambda: len(state.sessions) == 2 and sa not in {s.id for s in state.sessions})
        assert not b.ws.closed and not c.ws.closed and not errors(b) and not errors(c)
        await c.send(MANUAL)                                  # the survivors work
        await c.wait_for("session.updated")
        assert state.counters["sessions_replaced"] == 1
        for rt in (b, c):
            await rt.close()
        assert await wait_until(lambda: not state.sessions and state._reserved == 0)


async def test_one_key_cannot_take_the_slots_of_others():
    async with running_app(max_sessions=3) as client:
        state = client.app[STATE]
        hog = await mint(client)
        socks = []
        for _ in range(8):                                    # one key, as many connections as it likes
            rt = await ws(client, hog)
            await rt.wait_for("session.created")
            socks.append(rt)
        assert await wait_until(lambda: len(state.sessions) == 2)
        other = await ws(client, await mint(client))          # somebody else still gets in
        await other.wait_for("session.created")
        assert len(state.sessions) == 3
        # full now: a third key is refused, while the hog's own reconnect still works (it evicts itself)
        late = await ws(client, await mint(client))
        assert (await late.wait_for("error"))["error"]["code"] == "session_limit_reached"
        assert await closed(late)
        again = await ws(client, hog)
        await again.wait_for("session.created")
        assert await wait_until(lambda: len(state.sessions) == 3) and not other.ws.closed
        assert state.counters["sessions_rejected_capacity"] == 1
        for rt in socks + [other, again]:
            await rt.close()
        assert await wait_until(lambda: not state.sessions and state._reserved == 0)


async def test_keys_of_one_owner_share_the_cap_and_api_key_sessions_have_none():
    async with running_app() as client:
        state = client.app[STATE]
        first = await ws(client, await mint(client, owner="participant-1"))
        await first.wait_for("session.created")
        rts = [first]
        for _ in range(2):                                    # fresh key each time, same owner
            rt = await ws(client, await mint(client, owner="participant-1"))
            await rt.wait_for("session.created")
            rts.append(rt)
        assert (await first.wait_for("error"))["error"]["code"] == "session_replaced"
        stranger = await ws(client, await mint(client, owner="participant-2"))
        await stranger.wait_for("session.created")
        assert await wait_until(lambda: len(state.sessions) == 3)
        direct = []
        for _ in range(4):                                    # no ephemeral key (the operator's own API key): not capped
            rt = await ws(client)
            await rt.wait_for("session.created")
            direct.append(rt)
        assert len(state.sessions) == 7
        for rt in rts + [stranger] + direct:
            await rt.close()


async def test_cap_can_be_switched_off():
    async with running_app(max_sessions_per_token=0) as client:
        tok = await mint(client)
        rts = [await ws(client, tok) for _ in range(4)]
        for rt in rts:
            await rt.wait_for("session.created")
        assert len(client.app[STATE].sessions) == 4
        for rt in rts:
            await rt.close()


# ------------------------------------------------------------------ sessions per address


def _req(peer, xff=None):
    tr = mock.Mock()
    tr.get_extra_info = lambda name, default=None: (peer, 1234) if name == "peername" else default
    headers = {"X-Forwarded-For": xff} if xff is not None else {}
    return make_mocked_request("GET", "/v1/realtime", headers=headers, transport=tr)


@pytest.mark.parametrize("peer,xff,expect", [
    ("127.0.0.1", "203.0.113.7", "203.0.113.7"),                 # tunnel on this machine
    ("127.0.0.1", "6.6.6.6, 203.0.113.7", "203.0.113.7"),        # what the client wrote comes first: ignored
    ("10.0.0.5", "8.8.8.8,203.0.113.7", "203.0.113.7"),          # proxy on the private network
    ("93.184.216.34", "1.2.3.4", "93.184.216.34"),               # public peer: its header is its own claim
    ("127.0.0.1", None, None),                                   # local tool / proxy without the header: unknown
    ("127.0.0.1", "not-an-ip", None),
    ("192.168.1.20", None, "192.168.1.20"),                      # LAN client talking to the server directly
    ("::1", "2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"),
    ("127.0.0.1", "::ffff:203.0.113.7", "203.0.113.7"),
])
async def test_client_address(peer, xff, expect):
    assert client_ip(_req(peer, xff)) == expect


async def test_sessions_per_address_are_capped_and_unknown_addresses_are_not():
    async with running_app(max_sessions_per_ip=2) as client:
        state = client.app[STATE]
        xff = {"X-Forwarded-For": "203.0.113.7"}
        a = await ws(client, **xff)
        b = await ws(client, **{"X-Forwarded-For": "1.1.1.1, 203.0.113.7"})     # a forged first hop changes nothing
        for rt in (a, b):
            await rt.wait_for("session.created")
        c = await ws(client, **xff)
        assert (await c.wait_for("error"))["error"]["code"] == "session_limit_reached"
        assert await closed(c) and len(state.sessions) == 2 and state.counters["sessions_rejected_ip"] == 1
        d = await ws(client, **{"X-Forwarded-For": "203.0.113.8"})
        await d.wait_for("session.created")
        local = [await ws(client) for _ in range(3)]            # loopback without the header: not limited
        for rt in local:
            await rt.wait_for("session.created")
        await a.close()                                         # a slot of that address is free again
        assert await wait_until(lambda: len(state.sessions) == 5)
        e = await ws(client, **xff)
        await e.wait_for("session.created")
        for rt in [b, d, e] + local:
            await rt.close()


# ------------------------------------------------------------------ lifetime


async def test_session_past_its_lifetime_gets_an_error_and_is_closed():
    clock = Clock()
    async with running_app(max_session_s=3600, session_idle_timeout_s=0) as client:
        state = client.app[STATE]
        state.clock = clock
        old = await ws(client)
        await old.wait_for("session.created")
        clock.t += 3000
        young = await ws(client)
        await young.wait_for("session.created")
        assert state.reap() == []
        clock.t += 601                                         # old: 3601 s, young: 601 s
        tasks = state.reap()
        assert len(tasks) == 1 and len(state.sessions) == 1    # the slot is free at once
        err = await old.wait_for("error")
        assert err["error"]["code"] == "session_expired" and "60 minutes" in err["error"]["message"]
        assert await closed(old) and old.ws.close_code == 1000
        await asyncio.gather(*tasks)
        assert not young.ws.closed and not errors(young)
        assert state.counters["sessions_expired"] == 1
        await young.close()
        assert await wait_until(lambda: not state.sessions)


# ------------------------------------------------------------------ idle


async def test_idle_means_nothing_from_the_client_and_nothing_from_the_assistant():
    clock = Clock()
    eng = make_engine()
    s = Session(eng, make_config(), E.new_session("m"), clock=clock)
    s.start()
    clock.t += 100
    assert s.idle_s() == 100
    # silence a transport fills in for a missing stream is not the client
    s.feed_input_16k(silence(1.0, IN_SR))
    assert s.idle_s() == 100
    # a frame the client sent is, however quiet
    s.append_input(silence(0.1).astype("<i2").tobytes())
    assert s.idle_s() == 0
    clock.t += 50
    await s.handle({"type": "input_audio_buffer.clear"})        # any client event
    assert s.idle_s() == 0
    clock.t += 50
    # a response in progress: not idle, and the idle time starts when it ends
    await s.handle(MANUAL)
    clock.t += 500
    eng.llm.token_delay = 0.05
    await s.handle({"type": "response.create"})
    await asyncio.sleep(0.02)
    clock.t += 5000
    assert s.idle_s() == 0
    assert await wait_until(lambda: s.active is None)
    clock.t += 30
    assert s.idle_s() == 30
    await s.close()


async def test_idle_socket_is_closed_but_a_silently_streaming_mic_is_not():
    clock = Clock()
    async with running_app(session_idle_timeout_s=900, max_session_s=0) as client:
        state = client.app[STATE]
        state.clock = clock
        mute = await ws(client)                                # connected, then sends nothing at all
        quiet = await ws(client)                               # participant working silently: mic frames of silence
        for rt in (mute, quiet):
            await rt.wait_for("session.created")
        sq = next(s for s in state.sessions if s.id == quiet.events[0]["session"]["id"])
        for _ in range(4):                                     # 20 minutes pass
            clock.t += 300
            await quiet.append(silence(0.1))
            assert await wait_until(lambda: sq.last_activity == clock.t)
            state.reap()
        assert (await mute.wait_for("error"))["error"]["code"] == "session_idle_timeout"
        assert await closed(mute)
        assert not quiet.ws.closed and not errors(quiet) and list(state.sessions) == [sq]
        assert state.counters["sessions_idle_closed"] == 1
        await quiet.close()


async def test_background_reaper_closes_idle_sockets():
    """The same through the server's own watchdog task, in real time (sub-second timeout)."""
    async with running_app(session_idle_timeout_s=0.5, reap_interval_s=0.05) as client:
        state = client.app[STATE]
        mute = await ws(client)
        live = await ws(client)
        for rt in (mute, live):
            await rt.wait_for("session.created")
        t0 = time.monotonic()
        while not mute.ws.closed and time.monotonic() - t0 < 10:
            await live.append(silence(0.1), realtime=True)
        assert "session_idle_timeout" in errors(mute) and mute.ws.closed
        assert not live.ws.closed and len(state.sessions) == 1
        await live.close()


# ------------------------------------------------------------------ WebRTC


async def test_webrtc_offers_of_one_key_are_capped_and_a_later_one_replaces_the_oldest():
    pytest.importorskip("av")
    pytest.importorskip("aiortc")
    import ort.transport_webrtc as rtc
    from test_protocol_lifecycle import _offer

    with mock.patch.object(rtc, "KILL_FLUSH_S", 0.05):
        async with running_app() as client:
            state = client.app[STATE]
            # one key, four offers at once: two slots, the rest refused (nothing to evict yet)
            tok = await mint(client)
            results = await asyncio.gather(*[_offer(client, tok) for _ in range(4)])
            assert sorted(r.status for _, r in results) == [201, 201, 429, 429]
            assert len(state.calls) == 2 and state._reserved == 0
            first, second = list(state.calls.values())
            # a later offer with that key replaces its oldest call
            peer5, r5 = await _offer(client, tok)
            assert r5.status == 201 and len(state.sessions) == 2
            assert await wait_until(lambda: first.closed and first.session.closed)
            assert "session_replaced" in [e["error"]["code"] for e in first.pending_events() if e["type"] == "error"]
            assert not second.closed and len(state.calls) == 2
            for call in list(state.calls.values()):
                await call.close()
            for p, _ in results + [(peer5, r5)]:
                await p.close()
            assert not state.sessions


async def test_webrtc_lifetime_and_idle():
    pytest.importorskip("av")
    pytest.importorskip("aiortc")
    import ort.transport_webrtc as rtc
    from test_protocol_webrtc import _connect as rtc_connect

    clock = Clock()
    with mock.patch.object(rtc, "KILL_FLUSH_S", 0.05):
        async with running_app(max_session_s=3600, session_idle_timeout_s=900) as client:
            state = client.app[STATE]
            state.clock = clock
            # a connected peer: its (silent) microphone keeps it alive past the idle timeout ...
            peer, call_id = await rtc_connect(client, False)
            call = state.calls[call_id]
            for _ in range(4):
                clock.t += 400
                assert await wait_until(lambda: call.session.last_activity == clock.t)
                assert state.reap() == []
            # ... and at the end of its lifetime it is told why over the data channel, then hung up
            clock.t += 3600
            assert len(state.reap()) == 1 and not state.sessions
            assert await wait_until(lambda: any(e["type"] == "error" and e["error"]["code"] == "session_expired"
                                                for e in peer.events))
            assert await wait_until(lambda: call.closed and call.session.closed and not state.calls)
            await peer.close()


async def test_sideband_sockets_per_call_are_limited():
    pytest.importorskip("av")
    pytest.importorskip("aiortc")
    from test_protocol_webrtc import _connect as rtc_connect
    async with running_app() as client:
        peer, call_id = await rtc_connect(client, False)
        side = []
        for _ in range(4):
            rt = await RT.connect(client, path=f"/v1/realtime?call_id={call_id}")
            await rt.wait_for("session.created")
            side.append(rt)
        extra = await RT.connect(client, path=f"/v1/realtime?call_id={call_id}")
        assert (await extra.wait_for("error"))["error"]["code"] == "session_limit_reached"
        assert len(client.app[STATE].sessions) == 1
        for rt in side:
            await rt.close()
        await peer.close()


# ------------------------------------------------------------------ LLM budget


def _session(llm=None, **cfg):
    s = Session(make_engine(llm=llm or FakeLLM()), make_config(**cfg), E.new_session("gpt-realtime"))
    got = []
    s.add_listener(got.append)
    return s, got


async def _respond(s, got, **spec):
    n = len([e for e in got if e["type"] == "response.done"])
    await s.handle({"type": "response.create", "response": spec} if spec else {"type": "response.create"})
    assert await wait_until(lambda: len([e for e in got if e["type"] == "response.done"]) > n)
    return [e for e in got if e["type"] == "response.done"][-1]["response"]


async def test_llm_request_budget_stops_generation_with_a_clear_error():
    llm = FakeLLM()
    s, got = _session(llm, session_max_llm_requests=2)
    s.start()
    await s.handle(MANUAL)
    assert (await _respond(s, got))["status"] == "completed"
    assert (await _respond(s, got, conversation="none"))["status"] == "completed"     # out-of-band ones count too
    for _ in range(2):
        r = await _respond(s, got)
        assert r["status"] == "failed" and r["status_details"]["error"]["code"] == "session_budget_exceeded"
        assert "LLM request limit (2)" in r["status_details"]["error"]["message"]
    assert len(llm.calls) == 2                                  # nothing more was sent to the LLM
    errs = [e["error"] for e in got if e["type"] == "error"]
    assert [e["code"] for e in errs] == ["session_budget_exceeded"]                   # said once, not per response
    assert s.active is None and s.stats["llm_budget_exhausted"] == 2
    await s.handle(MANUAL)                                      # the session itself is still usable
    assert got[-1]["type"] == "session.updated"
    await s.close()


async def test_output_token_budget_cuts_a_running_response_and_refuses_the_next():
    llm = FakeLLM(["word " * 400])                              # ~500 tokens
    s, got = _session(llm, session_max_output_tokens=50)
    s.start()
    await s.handle(MANUAL)
    r = await _respond(s, got)
    assert r["status"] == "failed" and r["status_details"]["error"]["code"] == "session_budget_exceeded"
    said = "".join(e["delta"] for e in got if e["type"] == "response.output_text.delta")
    assert 0 < len(said) <= 50 * 4 + 8 and llm.cancelled == 1   # stopped mid-stream, the LLM stream was closed
    r = await _respond(s, got)
    assert r["status"] == "failed" and len(llm.calls) == 1
    await s.close()


async def test_hedged_and_reasked_upstream_requests_count():
    done = LLMEvent("done", usage={"prompt_tokens": 10, "completion_tokens": 7},
                    meta={"attempts": [{"provider": "a"}, {"provider": "b"}], "hedged": True, "reasked": 1})
    s, got = _session(FakeLLM([[LLMEvent("text_delta", text="hi"), done]]))
    s.start()
    await s.handle(MANUAL)
    assert (await _respond(s, got))["status"] == "completed"
    assert s.llm_requests == 3 and s.llm_output_tokens == 7     # 1 stream + 1 hedge + 1 re-ask
    await s.close()


async def test_speculative_requests_count_and_stop_at_the_budget():
    s, _ = _session(session_max_llm_requests=1)
    s.start()
    s._speech_item = "item_x"
    audio = silence(1.0, IN_SR)
    s._maybe_speculate(audio, IN_SR)
    assert s._spec is not None and s._spec["llm"] is not None
    assert await wait_until(lambda: s.llm_requests == 1)
    s._discard_spec()
    s._maybe_speculate(audio, IN_SR)                            # budget used up: transcribe, but no LLM request
    assert s._spec is not None and s._spec["llm"] is None
    await asyncio.sleep(0.05)
    assert s.llm_requests == 1 and len(s.engine.llm.calls) == 1
    await s.close()


async def test_default_budget_is_far_above_a_long_study():
    c = make_config()
    assert c.session_max_llm_requests >= 5000 and c.session_max_output_tokens >= 400_000
    assert c.max_session_s >= 3 * 3600 and c.session_idle_timeout_s >= 600


# ------------------------------------------------------------------ instructions / tools size


async def test_instructions_and_tools_are_size_limited():
    s, got = _session()
    before = s.public_session()

    def last_error():
        return [e for e in got if e["type"] == "error"][-1]["error"]

    await s.handle({"type": "session.update", "session": {"instructions": "x" * (E.MAX_INSTRUCTIONS_CHARS + 1)}})
    assert last_error()["code"] == "string_above_max_length" and last_error()["param"] == "session.instructions"
    tool = {"type": "function", "name": "f", "parameters": {"type": "object"}}
    await s.handle({"type": "session.update", "session": {"tools": [dict(tool, name=f"f{i}") for i in range(E.MAX_TOOLS + 1)]}})
    assert last_error()["code"] == "array_above_max_length"
    await s.handle({"type": "session.update", "session": {"tools": [dict(tool, description="d" * E.MAX_TOOLS_CHARS)]}})
    assert last_error()["code"] == "tools_too_large"
    await s.handle({"type": "response.create", "response": {"instructions": "x" * (E.MAX_INSTRUCTIONS_CHARS + 1)}})
    assert last_error()["param"] == "response.instructions" and not s.responses
    assert s.public_session() == before
    # at the limit it is accepted
    await s.handle({"type": "session.update", "session": {"instructions": "x" * E.MAX_INSTRUCTIONS_CHARS,
                                                          "tools": [dict(tool, name=f"f{i}") for i in range(E.MAX_TOOLS)]}})
    assert got[-1]["type"] == "session.updated"
    await s.close()


# ------------------------------------------------------------------ ephemeral keys / HTTP bodies


async def test_key_store_is_capped_and_expired_keys_make_room():
    async with running_app(max_tokens=3) as client:
        state = client.app[STATE]
        keys = [await mint(client) for _ in range(3)]
        for path, body in (("/v1/realtime/client_secrets", {"session": {"type": "realtime"}}),
                           ("/v1/realtime/sessions", {})):
            r = await client.post(path, json=body)
            assert r.status == 429 and (await r.json())["error"]["code"] == "token_limit_reached"
        assert len(state.tokens) == 3 and state.counters["tokens_rejected"] == 2
        assert state.authorize(keys[0])[0] is True              # keys already handed out still work
        state.tokens[keys[1]]["expires_at"] = time.time() - 1
        fresh = await mint(client)
        assert len(state.tokens) == 3 and keys[1] not in state.tokens and fresh in state.tokens


async def test_http_bodies_are_size_limited():
    async with running_app(max_http_body_bytes=64 * 1024) as client:
        state = client.app[STATE]
        big = {"session": {"type": "realtime", "instructions": "x" * (80 * 1024)}}
        for path in ("/v1/realtime/client_secrets", "/v1/realtime/sessions"):
            r = await client.post(path, json=big)
            assert r.status == 413, await r.text()
            assert (await r.json())["error"]["code"] == "request_too_large"
        r = await client.post("/v1/realtime/calls", data="v=0\r\n" + "a=x\r\n" * 20000,
                              headers={"Content-Type": "application/sdp"})
        assert r.status == 413 and (await r.json())["error"]["code"] == "request_too_large"
        assert not state.tokens and state._reserved == 0 and not state.sessions
        r = await client.post("/v1/realtime/client_secrets", json={"session": {"instructions": "x" * 1000}})
        assert r.status == 200


async def test_health_shows_limits_and_counters():
    async with running_app() as client:
        h = await (await client.get("/health")).json()
        for k in ("sessions_replaced", "sessions_expired", "sessions_idle_closed", "sessions_rejected_ip",
                  "sessions_rejected_capacity", "sessions_rejected_token", "tokens_rejected", "llm_budget_exhausted",
                  "tokens"):
            assert isinstance(h[k], int), k
        assert h["limits"]["max_sessions_per_token"] == 2 and h["limits"]["max_session_s"] == 10800


# ------------------------------------------------------------------ regular expressions in tool schemas


EVIL = "^(a+)+$"
VICTIM = "a" * 28 + "!"          # ~2^28 backtracking steps in `re`: tens of seconds if the pattern were run


async def test_catastrophic_pattern_is_not_run():
    schemas = [
        {"type": "object", "properties": {"q": {"type": "string", "pattern": EVIL}}, "required": ["q"]},
        {"type": "object", "patternProperties": {EVIL: {"type": "string"}}, "additionalProperties": False},
        {"type": "object", "propertyNames": {"pattern": EVIL}},
        {"type": "object", "properties": {"l": {"type": "array", "items": {"anyOf": [{"pattern": EVIL}, {"type": "null"}]}}}},
        {"$defs": {"s": {"pattern": EVIL}}, "type": "object", "properties": {"q": {"$ref": "#/$defs/s"}}},
        {"type": "object", "properties": {"q": {"type": "string", "format": "regex"}}},
    ]
    values = [{"q": VICTIM}, {VICTIM: "x"}, {VICTIM: 1}, {"l": [VICTIM]}, {"q": VICTIM}, {"q": "(" * 50}]
    t0 = time.perf_counter()
    for schema, v in zip(schemas, values):
        assert schema_errors(v, schema) == []
    assert time.perf_counter() - t0 < 1.0


async def test_everything_else_in_the_schema_still_applies():
    schema = {"type": "object", "required": ["pattern", "n"], "additionalProperties": False,
              "properties": {"pattern": {"type": "string", "enum": ["a", "b"], "pattern": "^a$"},   # a property *named* pattern
                             "n": {"type": "integer", "minimum": 1},
                             "o": {"type": "object", "patternProperties": {"^x": {"type": "integer"}},
                                   "additionalProperties": False, "required": ["k"]}},
              "default": {"pattern": "kept: this is data"}}
    clean = strip_regex_keywords(schema)
    assert clean["properties"]["pattern"] == {"type": "string", "enum": ["a", "b"]}
    assert clean["default"] == {"pattern": "kept: this is data"}
    assert clean["properties"]["o"] == {"type": "object", "required": ["k"]}       # would reject x1 otherwise
    assert schema["properties"]["pattern"]["pattern"] == "^a$"                     # the client's schema is not modified
    assert schema_errors({"pattern": "b", "n": 2, "o": {"k": 1, "x1": 5}}, schema) == []
    assert schema_errors({"pattern": "c", "n": 2}, schema)                         # enum
    assert schema_errors({"pattern": "a", "n": 0}, schema)                         # minimum
    assert schema_errors({"pattern": "a"}, schema)                                 # required
    assert schema_errors({"pattern": "a", "n": 1, "zzz": 1}, schema)               # additionalProperties
    assert schema_errors({"pattern": "a", "n": 1, "o": {}}, schema)                # nested required


async def test_remote_ref_in_a_schema_is_never_fetched():
    schema = {"type": "object", "properties": {"a": {"$ref": "http://127.0.0.1:9/internal.json"}}}
    with mock.patch("urllib.request.urlopen", side_effect=AssertionError("fetched a client-supplied URL")) as uo:
        assert schema_errors({"a": 1}, schema) == []
        assert not uo.called


# ------------------------------------------------------------------ what a failed response tells the client


SECRET = ("OpenRouter rejected the API key (HTTP 401): check OPENROUTER_API_KEY. "
          "(ProviderError: sk-or-v1-abc123 https://openrouter.ai/settings/credits)")


@pytest.mark.parametrize("script,code", [
    ([LLMEvent("error", error=SECRET, meta={"code": "invalid_api_key"})], "invalid_api_key"),
    ([LLMEvent("error", error=SECRET, meta={"code": "insufficient_credits"})], "insufficient_credits"),
    ([LLMEvent("error", error=SECRET)], "llm_error"),
    (lambda m, t: (_ for _ in ()).throw(RuntimeError(SECRET)), "server_error"),
])
async def test_provider_error_text_stays_on_the_server(script, code, caplog):
    caplog.set_level(logging.WARNING, logger="ort.session")
    async with running_app(make_engine(llm=FakeLLM([script]))) as client:
        rt = await ws(client)
        await rt.wait_for("session.created")
        await rt.send(MANUAL)
        await rt.send({"type": "response.create"})
        rd = await rt.wait_for("response.done")
        err = rd["response"]["status_details"]["error"]
        assert rd["response"]["status"] == "failed" and err["code"] == code and err["message"]
        wire = json.dumps(rt.events)
        for leak in ("OpenRouter", "OPENROUTER", "sk-or", "openrouter.ai", "401", "ProviderError"):
            assert leak not in wire, leak
        assert "sk-or-v1-abc123" in caplog.text                 # the operator still sees the cause
        await rt.close()


async def test_internal_error_text_of_an_event_handler_stays_on_the_server(caplog):
    s, got = _session()
    with mock.patch.object(Session, "_HANDLERS", {**Session._HANDLERS, "input_audio_buffer.clear":
                                                  lambda self, ev: (_ for _ in ()).throw(RuntimeError("/srv/secret/path"))}):
        await s.handle({"type": "input_audio_buffer.clear", "event_id": "e1"})
    err = got[-1]["error"]
    assert err["type"] == "server_error" and err["event_id"] == "e1" and "secret" not in err["message"]
    assert "/srv/secret/path" in caplog.text
    await s.close()


async def test_server_state_slot_bookkeeping_is_exact():
    st = ServerState(make_config(max_sessions=2), make_engine())
    a, _ = st.admit(None)
    b, _ = st.admit(None)
    none, refused = st.admit(None)
    assert none is None and refused[0] == 503 and st._reserved == 2
    st.release(a)
    st.release(a)                                               # idempotent
    assert st._reserved == 1 and not st.at_capacity()
    st.release(b)
    assert st._reserved == 0 and not st.sessions
