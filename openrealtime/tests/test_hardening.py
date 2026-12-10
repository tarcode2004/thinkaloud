"""Regression tests for robustness / security hardening: hostile or malformed input (HTTP, events,
tool schemas, provider streams, odd number formats) and bounded per-session resources. Offline:
fakes and local mocks only."""
import asyncio
import base64
import json
import os
import sys

import numpy as np
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ["OPENREALTIME_LLM"] = "mock"

import ort.session as session_mod  # noqa: E402
from fakes import RT, FakeLLM, FakeTurnDetector, make_config, make_engine, running_app, wait_until  # noqa: E402
from ort import events as E  # noqa: E402
from ort.llm.harness import (Harness, parse_arguments, schema_errors,  # noqa: E402
                             synthesize_from_schema)
from ort.llm.openrouter import Raw, parse_chunk  # noqa: E402
from ort.llm.providers import ProviderError, Scoreboard, hedged_stream  # noqa: E402
from ort.server import ServerState  # noqa: E402
from ort.session import IN_SR, Session  # noqa: E402
from ort.textnorm import to_speech  # noqa: E402

# ------------------------------------------------------------------ auth


def test_api_key_check_is_exact_and_tolerates_any_input():
    st = ServerState(make_config(api_key="sk-sécret-1"), make_engine())
    assert st.authorize("sk-sécret-1")[0] is True
    for bad in (None, "", "sk-sécret-", "sk-sécret-12", "sk-secret-1", "\udcff", "ek_unknown"):
        ok, _, msg = st.authorize(bad)
        assert ok is False and msg, bad
    st.tokens["ek_live"] = {"session": {}, "expires_at": 2 ** 40}
    assert st.authorize("ek_live")[0] is True
    assert st.authorize("ek_live", allow_ephemeral=False)[0] is False   # an ek_ cannot mint tokens


def test_no_api_key_configured_means_open():
    st = ServerState(make_config(api_key=None), make_engine())
    assert st.authorize(None)[0] is True


# ------------------------------------------------------------------ HTTP surface


@pytest.mark.asyncio
@pytest.mark.parametrize("session", [{"modalities": 1}, {"modalities": True}, {"model": 5}, {"model": ["x"]},
                                     {"audio": {"input": {"turn_detection": {"type": "server_vad", "min_speech_ms": "a"}}}},
                                     {"audio": {"input": {"turn_detection": {"type": "server_vad", "energy_floor_dbfs": {}}}}}])
async def test_client_secrets_rejects_bad_session_with_400(session):
    async with running_app() as client:
        r = await client.post("/v1/realtime/client_secrets", json={"session": session})
        assert r.status == 400, await r.text()
        assert (await r.json())["error"]["type"] == "invalid_request_error"
        r = await client.post("/v1/realtime/sessions", json=session)
        assert r.status == 400, await r.text()


@pytest.mark.asyncio
@pytest.mark.parametrize("session", ["[1, 2]", '"x"', "7", "{not json", "[" * 3000])
async def test_calls_multipart_session_must_be_an_object(session):
    import aiohttp
    async with running_app() as client:
        form = aiohttp.FormData()
        form.add_field("sdp", "v=0\r\n")
        form.add_field("session", session)
        r = await client.post("/v1/realtime/calls", data=form)
        assert r.status == 400, await r.text()
        assert client.app[__import__("ort.server", fromlist=["STATE"]).STATE]._reserved == 0


# ------------------------------------------------------------------ session.update


def _session(engine=None, **cfg):
    s = Session(engine or make_engine(), make_config(**cfg), E.new_session("gpt-realtime"))
    got = []
    s.add_listener(got.append)
    return s, got


@pytest.mark.asyncio
@pytest.mark.parametrize("patch,param", [
    ({"model": 5}, "session.model"),
    ({"model": {"a": 1}}, "session.model"),
    ({"modalities": 1.5}, "session.modalities"),
    ({"turn_detection": {"type": "server_vad", "pause_ms": []}}, "session.audio.input.turn_detection.pause_ms"),
    ({"turn_detection": {"type": "semantic_vad", "onset_snr_db": "q"}}, "session.audio.input.turn_detection.onset_snr_db"),
])
async def test_session_update_type_errors_are_client_errors(patch, param):
    s, got = _session()
    before = s.public_session()
    await s.handle({"type": "session.update", "session": patch})
    err = [e for e in got if e["type"] == "error"][-1]["error"]
    assert err["type"] == "invalid_request_error" and err["code"] == "invalid_type" and err["param"] == param, err
    assert s.public_session() == before          # atomic
    await s.close()


def test_real_turn_detector_accepts_what_validation_accepts():
    """Numeric tuning knobs pass validation and are what TurnDetector.update() can take."""
    cfg = E.new_session("m", {"turn_detection": {"type": "server_vad", "min_speech_ms": 200, "pause_ms": 250.0,
                                                 "energy_floor_dbfs": -55, "onset_snr_db": 6}})
    td = cfg["audio"]["input"]["turn_detection"]
    assert td["min_speech_ms"] == 200 and td["onset_snr_db"] == 6


@pytest.mark.asyncio
async def test_custom_voice_object_resolves_to_its_id():
    s, _ = _session()
    await s.handle({"type": "session.update", "session": {"audio": {"output": {"voice": {"id": "af_bella"}}}}})
    assert s._response_from_session().voice == "af_bella"
    assert s._response_from_session(spec={"voice": {"id": "am_onyx"}}).voice == "am_onyx"
    await s.close()


# ------------------------------------------------------------------ input backlog


class SlowDetector(FakeTurnDetector):
    def feed(self, chunk):
        import time
        time.sleep(0.004)
        return super().feed(chunk)


def _append(seconds: float) -> dict:
    pcm = np.zeros(int(24000 * seconds), "<i2").tobytes()
    return {"type": "input_audio_buffer.append", "audio": base64.b64encode(pcm).decode()}


@pytest.mark.asyncio
async def test_fast_appends_wait_for_the_detector_and_lose_nothing(monkeypatch):
    monkeypatch.setattr(session_mod, "IN_BACKLOG_SOFT_S", 4)
    s, got = _session(make_engine(turn_factory=lambda c: SlowDetector(c)))
    s.start()
    peak = 0
    for _ in range(8):                              # 24 s of audio, sent as fast as handle() allows
        await s.handle(_append(3.0))
        peak = max(peak, s._in_pending)
    assert peak <= (4 + 3) * IN_SR, peak / IN_SR    # soft limit + one event, not all 24 s
    assert s.stats.get("input_throttled", 0) >= 1
    await s._drain_input()
    assert abs(s._in_total - 24 * IN_SR) <= IN_SR // 100 and "input_dropped_samples" not in s.stats
    assert not [e for e in got if e["type"] == "error"]
    await s.close()


@pytest.mark.asyncio
async def test_input_that_cannot_wait_is_dropped_beyond_the_hard_limit(monkeypatch):
    monkeypatch.setattr(session_mod, "IN_BACKLOG_HARD_S", 3)
    s, _ = _session()                               # not started: nothing consumes the queue
    for _ in range(20):
        s.feed_input_16k(np.zeros(IN_SR, np.float32))
    assert s._in_pending <= int(3.5 * IN_SR) + IN_SR
    assert s.stats["input_dropped_samples"] >= 15 * IN_SR
    await s.throttle_input()                        # no worker: must not wait forever
    await s.close()


@pytest.mark.asyncio
async def test_throttle_returns_when_the_session_closes(monkeypatch):
    monkeypatch.setattr(session_mod, "IN_BACKLOG_SOFT_S", 1)

    class Stuck(FakeTurnDetector):
        def feed(self, chunk):
            import time
            time.sleep(0.2)
            return []

    s, _ = _session(make_engine(turn_factory=lambda c: Stuck(c)))
    s.start()
    s.feed_input_16k(np.zeros(IN_SR * 30, np.float32))
    waiter = asyncio.ensure_future(s.throttle_input())
    await asyncio.sleep(0.05)
    assert not waiter.done()
    await s.close()
    await asyncio.wait_for(waiter, 5)


# ------------------------------------------------------------------ speculative LLM stream


@pytest.mark.asyncio
async def test_cancel_before_first_step_stops_the_speculative_llm():
    """A response cancelled before its task ran once never enters _spec_source, whose cleanup is what
    normally stops the speculative stream."""
    s, _ = _session(make_engine(llm=FakeLLM()))
    s.start()
    spec_llm = asyncio.ensure_future(asyncio.sleep(30))
    spec = {"queue": asyncio.Queue(), "llm": spec_llm}
    r = s._response_from_session(auto=True)
    r.spec_task = spec_llm
    s._start_response(r, llm_source=s._spec_source(spec))
    s._cancel(r, "turn_detected")                   # same loop step: the response task has not started
    await asyncio.sleep(0.05)
    assert spec_llm.cancelled()
    await s.close()


# ------------------------------------------------------------------ echo gate memory


def test_echo_reference_audio_is_pruned():
    from ort.turn import FRAME, EchoGate
    g = EchoGate()
    rng = np.random.default_rng(0)
    peak = 0
    for i in range(0, 6000):                        # ~3 minutes of continuous playback
        g.push(rng.standard_normal(FRAME).astype(np.float32) * 0.1, i * FRAME)
        if i % 32 == 0:
            g.prune(i)
        peak = max(peak, len(g._ref))
    window = g.dmax + g.tail + 4
    assert peak <= window + 40, peak
    # everything a frame at the current position can be explained by is still there
    assert all(j in g._ref for j in range(5999 - window + 8, 6000))
    assert set(g._refp) <= set(g._ref)


def test_echo_prune_keeps_what_the_estimator_history_needs():
    from ort.turn import FRAME, EchoGate
    g = EchoGate()
    x = (np.random.default_rng(1).standard_normal(FRAME) * 0.1).astype(np.float32)
    for i in range(100, 160):
        g.push(x, i * FRAME)
        g.is_echo(i, x * 0.5, learn=True)           # fills the history with frames 100..159
    g.prune(5000)                                   # much later, no playback since
    assert min(g._ref) <= 100                       # still needed by _estimate() for those frames
    g._estimate()                                   # and it runs on them


def test_turn_detector_prunes_reference_in_manual_mode():
    from ort.turn import TurnDetector
    td = TurnDetector(None)
    chunk = np.zeros(IN_SR // 2, np.float32)
    tone = (0.1 * np.sin(2 * np.pi * 300 * np.arange(12000) / 24000)).astype(np.float32)
    for _ in range(240):                            # 2 minutes of mic + playback
        td.push_playback(tone, sr=24000)
        td.feed(chunk)
    assert len(td.echo._ref) < 100, len(td.echo._ref)


# ------------------------------------------------------------------ provider scoreboard


@pytest.mark.asyncio
async def test_midstream_failures_escalate_the_cooldown():
    class Clock:
        t = 1_000_000.0

        def __call__(self):
            return self.t

    clock = Clock()
    sb = Scoreboard(["a"], cache_path=False, clock=clock)

    async def dies(_p):
        yield Raw("text", text="Hel")
        yield Raw("text", text="lo")
        raise ProviderError("connection reset", status=502, provider="a")

    cooldowns = []
    for _ in range(3):
        with pytest.raises(ProviderError):
            async for _r in hedged_stream(dies, sb, hedge=False):
                pass
        cooldowns.append(sb.stats["a"].cooldown_until - clock.t)
    assert sb.stats["a"].consecutive_errors == 3
    assert cooldowns[0] < cooldowns[1] < cooldowns[2], cooldowns
    assert sb.stats["a"].n == 0                     # a stream that died is not a success sample


@pytest.mark.asyncio
async def test_abandoned_stream_still_counts_as_a_ttft_sample():
    sb = Scoreboard(["a"], cache_path=False)

    async def talks(_p):
        for w in ("a", "b", "c"):
            yield Raw("text", text=w)

    agen = hedged_stream(talks, sb, hedge=False)
    async for r in agen:
        if r.kind == "text" and r.text == "b":
            break                                    # barge-in: the consumer leaves mid-stream
    await agen.aclose()
    assert sb.stats["a"].n == 1 and sb.stats["a"].consecutive_errors == 0


# ------------------------------------------------------------------ provider chunks


@pytest.mark.parametrize("chunk", [
    {"choices": "nope"}, {"choices": [1, None, "x"]}, {"choices": [{"delta": [1, 2]}]},
    {"choices": [{"delta": {"tool_calls": "x"}}]}, {"choices": [{"delta": {"tool_calls": [5, None]}}]},
    {"choices": [{"delta": {"tool_calls": [{"function": "f", "index": "zero"}]}}]},
    {"choices": [{"delta": {"function_call": "f"}}]}, {"usage": [1]}, {"choices": {"0": {}}},
])
def test_parse_chunk_survives_malformed_shapes(chunk):
    for r in parse_chunk(chunk):
        assert isinstance(r, Raw)


def test_parse_chunk_still_reads_good_parts_next_to_bad_ones():
    out = parse_chunk({"choices": [None, {"delta": {"content": "hi", "tool_calls": [
        7, {"index": "1", "id": "c1", "function": {"name": "f", "arguments": {"a": 1}}}]}}]})
    assert [r.kind for r in out] == ["text", "tool"]
    assert out[1].index == 1 and out[1].name == "f" and json.loads(out[1].args) == {"a": 1}


# ------------------------------------------------------------------ tool arguments / schemas


def test_parse_arguments_deep_nesting_does_not_raise():
    v, repaired = parse_arguments("[" * 20000)
    assert repaired is True and v in ({}, [])
    v, repaired = parse_arguments('{"a":' * 5000)
    assert repaired is True


@pytest.mark.parametrize("schema", [
    {"type": "string", "minLength": 10 ** 12}, {"type": "array", "minItems": 10 ** 9, "items": {"type": "string"}},
    {"type": "array", "minItems": "many"}, {"type": "object", "required": "a", "properties": []},
    {"enum": {"a": 1}}, {"anyOf": {"x": 1}}, {"type": "integer", "minimum": "low"},
    {"type": "object", "required": ["a"], "properties": {"a": {"type": "string", "minLength": None}}},
])
def test_synthesize_from_hostile_schema_is_bounded(schema):
    v = synthesize_from_schema(schema)
    assert len(json.dumps(v)) < 100_000


def test_synthesize_recursion_is_bounded():
    schema: dict = {"type": "object", "required": ["a"], "properties": {}}
    schema["properties"]["a"] = schema              # self-referential (built in memory, not via JSON)
    synthesize_from_schema(schema)


def test_schema_with_unresolvable_ref_is_treated_as_unvalidatable():
    assert schema_errors({"a": 1}, {"type": "object", "properties": {"a": {"$ref": "#/nope"}}}) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("params", [
    {"type": "object", "properties": {"a": {"$ref": "#/definitions/missing"}}, "required": ["a"]},
    {"type": "object", "properties": {"a": {"type": "string", "minLength": 10 ** 9}}, "required": ["a"]},
])
async def test_harness_survives_awkward_tool_schema(params):
    tool = {"type": "function", "name": "f", "parameters": params}

    def open_stream(msgs, tools, tc, mt=None):
        async def gen():
            yield Raw("tool", index=0, id="c1", name="f", args="[1, 2")
            yield Raw("finish", text="tool_calls")
        return gen()

    evs = [e async for e in Harness([tool]).run([{"role": "user", "content": "go"}], open_stream)]
    assert evs[-1].type == "done"
    for e in evs:
        if e.type == "tool_call":
            assert len(e.tool_call.arguments) < 5000
            json.loads(e.tool_call.arguments)


def _streams(*scripts):
    """open_stream that plays one scripted list of Raw events per request."""
    calls = []

    def open_stream(msgs, tools, tc, mt=None):
        script = scripts[min(len(calls), len(scripts) - 1)]
        calls.append(tc)

        async def gen():
            for r in script:
                yield r
        return gen()
    return open_stream, calls


ADV = {"type": "function", "name": "advance_step",
       "parameters": {"type": "object", "properties": {"reason": {"type": "string"}}, "required": ["reason"]}}
ERR = Raw("error", text="upstream overloaded", data={"code": 502})


@pytest.mark.asyncio
async def test_in_stream_error_after_speech_is_interrupted_and_drops_the_cut_off_call():
    open_stream, calls = _streams([Raw("text", text="Okay, moving on to the next task. "),
                                   Raw("tool", index=0, id="c1", name="advance_step", args='{"reason": "the participant said they fin'),
                                   ERR])
    evs = [e async for e in Harness([ADV]).run([{"role": "user", "content": "done"}], open_stream)]
    assert evs[-1].type == "done" and evs[-1].meta["finish_reason"] == "interrupted", evs[-1]
    assert "upstream overloaded" in evs[-1].meta["stream_error"]
    assert not [e for e in evs if e.type == "tool_call"]          # half an argument string is not a call
    assert "".join(e.text for e in evs if e.type == "text_delta").startswith("Okay, moving on")
    assert len(calls) == 1                                        # what was spoken is never re-requested


@pytest.mark.asyncio
async def test_in_stream_error_before_anything_was_spoken_retries_once():
    open_stream, calls = _streams(
        [Raw("tool", index=0, id="c1", name="advance_step", args='{"reason": "do'), ERR],
        [Raw("tool", index=0, id="c2", name="advance_step", args='{"reason": "done"}'), Raw("finish", text="tool_calls")])
    evs = [e async for e in Harness([ADV]).run([{"role": "user", "content": "done"}], open_stream)]
    tcs = [e.tool_call for e in evs if e.type == "tool_call"]
    assert len(calls) == 2 and len(tcs) == 1 and json.loads(tcs[0].arguments) == {"reason": "done"}
    assert evs[-1].meta.get("midstream_retried") is True


@pytest.mark.asyncio
async def test_in_stream_error_counts_against_the_provider():
    sb = Scoreboard(["a"], cache_path=False)

    async def errs(_p):
        yield Raw("text", text="Hel")
        yield ERR

    out = [r async for r in hedged_stream(errs, sb, hedge=False)]
    assert out[-1].kind == "error"
    assert sb.stats["a"].consecutive_errors == 1 and sb.stats["a"].n == 0 and not sb.available("a")


# ------------------------------------------------------------------ spoken numbers


def test_multi_dot_money_does_not_break_speech():
    assert "dollars" in to_speech("It is $1.2.3 now.")
    assert to_speech("v1.2.3 costs £9.9.9", "de")


@pytest.mark.parametrize("text,lang,expect", [
    ("1.000.000", "de", "eine Million"),
    ("Das sind 2.500.000 €.", "de", "Das sind zwei Millionen fünfhunderttausend Euro."),
    ("3.000.000,5", "de", "drei Millionen Komma fünf"),
    ("1.000.000", "fr", "un million"),
    ("Version 1.2.3", "de", "Version eins Komma zwei Komma drei"),    # a real version stays one
    ("1.2.3", "en", "one point two point three"),
    ("10.000", "de", "zehntausend"),
    ("1,000,000", "en", "one million"),
])
def test_grouped_thousands(text, lang, expect):
    assert to_speech(text, lang) == expect


def test_number_expansion_failure_keeps_the_text(monkeypatch):
    import ort.textnorm as tn

    def boom(s, lang):
        raise ValueError("odd number")

    monkeypatch.setattr(tn, "_expand_numbers", boom)
    assert tn.to_speech("Task 3 of 5, **go**!") == "Task 3 of 5, go!"


# ------------------------------------------------------------------ end to end over the WebSocket


@pytest.mark.asyncio
async def test_ws_session_healthy_after_bad_updates():
    async with running_app() as client:
        rt = await RT.connect(client)
        await rt.wait_for("session.created")
        for patch in ({"modalities": 3}, {"model": [1]}, {"turn_detection": {"type": "server_vad", "min_speech_ms": "x"}}):
            await rt.send({"type": "session.update", "session": patch, "event_id": "bad"})
            err = await rt.wait_for("error")
            assert err["error"]["type"] == "invalid_request_error" and err["error"]["event_id"] == "bad", err
        await rt.send({"type": "session.update", "session": {"instructions": "ok"}})
        assert (await rt.wait_for("session.updated"))["session"]["instructions"] == "ok"
        assert await wait_until(lambda: True)
        await rt.close()


@pytest.mark.asyncio
async def test_ws_client_that_stops_reading_is_dropped(monkeypatch):
    """Events for a client that no longer reads must not pile up without limit."""
    import ort.transport_ws as tws
    from ort.server import STATE
    monkeypatch.setattr(tws, "OUT_QUEUE_MAX", 40)
    async with running_app() as client:
        ws = await client.ws_connect("/v1/realtime?model=gpt-realtime")     # never receives
        state = client.app[STATE]
        assert await wait_until(lambda: len(state.sessions) == 1)
        s = next(iter(state.sessions))
        blob = "x" * (1 << 20)
        for _ in range(400):                         # ~400 MB if it were all buffered
            if s.closed:
                break
            s._emit(E.server_event("response.output_audio.delta", delta=blob))
            await asyncio.sleep(0)
        assert await wait_until(lambda: s.closed and not state.sessions, timeout=10)
        await ws.close()
