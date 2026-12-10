"""Background noise and bystanders: Whisper hallucinations / prompt leaks are not transcripts, and
quiet speech of other people in the room is not the user (primary-speaker gate).

Offline and CPU only. Text rules are pure; the STT guard runs with made-up decoder confidences
and the real Silero VAD; the turn-detector tests run the real detector (Silero on CPU) on
mixtures built from the near-field recordings in the repo's tests/fixtures: a second utterance
made quieter, low-passed and reverberated is the "bystander", white noise the room. The protocol
tests use the fakes and check what a client receives."""
import os
import sys
import wave
from types import SimpleNamespace

import numpy as np
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ["OPENREALTIME_LLM"] = "mock"

from fakes import RT, FakeSTT, FakeTurnDetector, make_engine, running_app, silence, tone, wait_until  # noqa: E402
from ort import noise  # noqa: E402
from ort.config import Config  # noqa: E402
from ort.noise import Evidence, classify, is_prompt_leak, stock_phrase  # noqa: E402

SR = 16000
FIXTURES = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "tests", "fixtures")
needs_fixtures = pytest.mark.skipif(not os.path.exists(os.path.join(FIXTURES, "done_en.wav")),
                                    reason="repo tests/fixtures/*.wav not available")


# The prompt the platform sends (server/src/routes/participant.ts, transcriptionConfig).
def platform_prompt(name: str = "English") -> str:
    return (f"A usability-test participant thinking aloud in {name} while using a website. "
            f"Transcribe only clearly spoken {name} words; leave background noise untranscribed.")


# ====================================================================== text rules

@pytest.mark.parametrize("text", [
    "Transcribe only", "Transcribe only in English", "Transcribe only in English.",      # seen in production
    "Transcribe only clearly spoken English words.", "leave background noise untranscribed",
    "Transcribe only in English as a teacher.",                                         # real Whisper, CPU, white noise
    "A usability-test participant thinking aloud in English while using a website.",
    "Transcribe only clearly spoken English words; leave background noise untranscribed. Thank you.",
    platform_prompt(),
])
def test_prompt_coming_back_is_a_leak(text):
    assert is_prompt_leak(text, platform_prompt())
    assert classify(text, platform_prompt()) == "prompt_leak"


def test_prompt_leak_in_other_languages():
    assert is_prompt_leak("Transcribe only in German", platform_prompt("German"))
    de = "Eine Testperson denkt laut auf Deutsch. Transkribiere nur deutlich gesprochene deutsche Wörter."
    assert is_prompt_leak("Transkribiere nur deutsche Wörter.", de)
    assert is_prompt_leak("Eine Testperson denkt laut", de)
    assert not is_prompt_leak("Ich bin jetzt fertig mit der Aufgabe.", de)


@pytest.mark.parametrize("text", [
    "English.", "In English.", "using a website", "I am using a website and it is in English.",
    "I only see English words here.", "The background is a bit noisy.", "So, I'll tell you again.",
    "Okay, I think I have seen everything I wanted to see there.", "Thank you.", "Only the words are clearly spoken here I think",
    "", "...",
])
def test_ordinary_speech_sharing_words_with_the_prompt_is_kept(text):
    assert not is_prompt_leak(text, platform_prompt())
    assert classify(text, platform_prompt()) is None


def test_no_prompt_no_leak():
    assert not is_prompt_leak("Transcribe only", None) and not is_prompt_leak("Transcribe only", "")
    assert not is_prompt_leak("hello there", "x")


@pytest.mark.parametrize("text,kind", [
    ("Thanks for watching!", "always"), ("Thank you for watching.", "always"), ("Please subscribe.", "always"),
    ("Subtitles by the Amara.org community", "always"), ("Subtitles by Jane Doe", "always"),
    ("Untertitel im Auftrag des ZDF, 2020", "always"), ("Untertitelung des ZDF für funk, 2017", "always"),
    ("Vielen Dank fürs Zuschauen!", "always"), ("Sous-titres réalisés para la communauté d'Amara.org", "always"),
    ("Sous-titrage ST' 501", "always"), ("Subtítulos realizados por la comunidad de Amara.org", "always"),
    ("Gracias por ver el video.", "always"), ("Merci d'avoir regardé cette vidéo !", "always"),
    ("Thank you.", "classic"), ("Thank you very much.", "classic"), ("you", "classic"), ("Bye.", "classic"),
    ("Bye-bye.", "classic"), ("Vielen Dank.", "classic"), ("Danke schön.", "classic"), ("Tschüss.", "classic"),
    ("Gracias.", "classic"), ("Merci.", "classic"), ("Au revoir.", "classic"),
    ("Thank you, that was easy to find.", None), ("I would give it a five.", None), ("Yes.", None), ("Okay.", None),
    ("♪", None), ("", None),
])
def test_stock_phrases(text, kind):
    assert stock_phrase(text) == kind


STRONG = Evidence(voiced_ms=560, level_db=-20.0, ref_db=-19.0)


def test_credit_lines_are_noise_whatever_the_audio():
    for t in ("Thanks for watching!", "Untertitel im Auftrag des ZDF, 2020", "Subtitles by the Amara.org community"):
        assert classify(t, None, STRONG) == "stock_phrase"
        assert classify(t) == "stock_phrase"


@pytest.mark.parametrize("text", ["Thank you.", "Thank you very much.", "Bye.", "Vielen Dank.", "Danke.", "Gracias.", "Merci."])
def test_clearly_spoken_courtesy_comes_through(text):
    assert classify(text, platform_prompt(), STRONG) is None
    assert classify(text, platform_prompt(), Evidence(voiced_ms=400)) is None                       # no reference yet
    assert classify(text, platform_prompt(), Evidence(voiced_ms=700, level_db=-26.0, ref_db=-20.0)) is None   # 6 dB quieter
    assert classify(text, platform_prompt(), None) is None                                         # manual commit: no evidence


@pytest.mark.parametrize("ev,why", [
    (Evidence(voiced_ms=96, level_db=-20.0, ref_db=-19.0), "hardly any voiced audio"),
    (Evidence(voiced_ms=0), "no voiced audio"),
    (Evidence(voiced_ms=800, level_db=-36.0, ref_db=-20.0), "16 dB below the user's level: a bystander"),
    (Evidence(voiced_ms=2600, level_db=-34.0, ref_db=-20.0, escaped=True), "quiet babble let through for being sustained"),
    (Evidence(voiced_ms=6000, level_db=-20.0, ref_db=-20.0), "6 s of speech cannot be a two-word phrase"),
])
def test_courtesy_phrase_over_weak_audio_is_noise(ev, why):
    for text in ("Thank you.", "Vielen Dank.", "Bye."):
        assert classify(text, platform_prompt(), ev) == "weak_audio", why
    # anything that is not a stock phrase is never touched by the acoustic rules
    assert classify("So, I'll tell you again.", platform_prompt(), ev) is None
    assert classify("Yes.", platform_prompt(), ev) is None


def test_classify_knobs():
    quiet = Evidence(voiced_ms=800, level_db=-31.0, ref_db=-20.0)
    assert classify("Thank you.", None, quiet, margin_db=9) == "weak_audio"
    assert classify("Thank you.", None, quiet, margin_db=15) is None
    assert classify("Thank you.", None, Evidence(voiced_ms=200), min_voiced_ms=300) == "weak_audio"
    assert classify("Thank you.", None, Evidence(voiced_ms=200), min_voiced_ms=0) is None


def test_config_env(monkeypatch):
    c = Config.from_env()
    assert c.noise_filter is True and c.primary_gate is True and c.primary_margin_db == Config.primary_margin_db
    assert c.turn_defaults()["primary_escape_ms"] == 2000 and c.barge_in_min_speech_ms == 250
    for k, v in {"ORT_NOISE_FILTER": "0", "ORT_PRIMARY_GATE": "off", "ORT_PRIMARY_MARGIN_DB": "14.5",
                 "ORT_PRIMARY_ESCAPE_MS": "1200", "ORT_PRIMARY_CEILING_DBFS": "-30", "ORT_BARGE_IN_MIN_SPEECH_MS": "400",
                 "ORT_HALLUCINATION_MIN_VOICED_MS": "150"}.items():
        monkeypatch.setenv(k, v)
    c = Config.from_env()
    assert (c.noise_filter, c.primary_gate, c.primary_margin_db, c.hallucination_min_voiced_ms) == (False, False, 14.5, 150)
    assert c.turn_defaults() == {"primary_gate": False, "primary_margin_db": 14.5, "primary_escape_ms": 1200,
                                 "primary_ceiling_dbfs": -30.0, "barge_in_min_speech_ms": 400}
    monkeypatch.setenv("ORT_PRIMARY_MARGIN_DB", "nan")
    monkeypatch.setenv("ORT_PRIMARY_ESCAPE_MS", "soon")
    c = Config.from_env()
    assert c.primary_margin_db == Config.primary_margin_db and c.primary_escape_ms == 2000


# ====================================================================== audio helpers

def load(name: str) -> np.ndarray:
    """A fixture utterance at 16 kHz, trimmed to its speech (50 ms margins)."""
    from ort.audio import resample
    with wave.open(os.path.join(FIXTURES, name + ".wav")) as w:
        x = np.frombuffer(w.readframes(w.getnframes()), "<i2").astype(np.float32) / 32768
        x = resample(x, w.getframerate(), SR)
    idx = np.flatnonzero(np.abs(x) > 0.01)
    return x[max(0, idx[0] - 800):idx[-1] + 800].astype(np.float32)


def gain(x: np.ndarray, db: float) -> np.ndarray:
    return (x * 10 ** (db / 20)).astype(np.float32)


def far(x: np.ndarray, db: float, rt60: float = 0.4, seed: int = 1) -> np.ndarray:
    """`x` as a bystander across the room: reverberant, low-passed (3 kHz), `db` below its own level."""
    from scipy.signal import butter, lfilter
    rng = np.random.default_rng(seed)
    n = int(rt60 * SR)
    h = rng.standard_normal(n) * np.exp(-6.9 * np.arange(n) / n)
    h[0] = 0
    h /= np.sqrt((h ** 2).sum())
    y = 0.5 * x + 0.9 * np.convolve(x, h)[:len(x)]
    b, a = butter(2, 3000 / (SR / 2))
    y = lfilter(b, a, y)
    y = y * np.sqrt((x ** 2).mean() / (y ** 2).mean())
    return gain(y, db)


def sil(seconds: float) -> np.ndarray:
    return np.zeros(int(seconds * SR), np.float32)


def room(x: np.ndarray, db: float = -55.0, seed: int = 0) -> np.ndarray:
    """Add steady room noise at `db` dBFS."""
    return (x + np.random.default_rng(seed).standard_normal(len(x)) * 10 ** (db / 20)).astype(np.float32)


def feed(td, x: np.ndarray, chunk: int = 320) -> list:
    ev = []
    for i in range(0, len(x), chunk):
        ev.extend(td.feed(x[i:i + chunk]))
    return ev


def types(ev) -> list[str]:
    return [e.type for e in ev]


def ms(samples: int) -> int:
    return samples * 1000 // SR


# ====================================================================== STT guard (decoder fields faked)

def _guard(text: str, audio: np.ndarray, avg_logprob: float = -0.25, prompt: str | None = None, **kw):
    from ort.stt import STT, Transcript
    stt = STT(device="cpu", **kw)          # nothing is loaded: the guard needs no model but Silero
    r = Transcript(text, "en", no_speech_prob=1e-9, avg_logprob=avg_logprob, tokens=len(text.split()) + 1, raw=text)
    energy = float(np.sqrt(np.mean(audio * audio)))
    return stt._guard(r, energy, len(audio) / SR, audio, prompt)


@needs_fixtures
def test_stt_guard_drops_prompt_leak_and_keeps_speech():
    babble = room(far(np.concatenate([load("wander"), load("how_went")]), -18))
    for leak in ("Transcribe only", "Transcribe only in English."):
        r = _guard(leak, babble, prompt=platform_prompt())
        assert r.text == "" and r.filtered == "prompt_leak", r
    # the same words without that prompt (somebody dictating) are a transcript like any other
    assert _guard("Transcribe only in English.", room(load("done_en")), prompt="Shop names: Aurora.").text
    said = "Okay, I think I have seen everything I wanted to see there."
    r = _guard(said, room(load("done_en")), prompt=platform_prompt())
    assert r.text == said and r.filtered is None
    # switched off: nothing is checked against the prompt
    assert _guard("Transcribe only", babble, prompt=platform_prompt(), noise_filter=False).text == "Transcribe only"


@needs_fixtures
def test_stt_guard_thank_you_real_versus_hallucinated():
    # ~0.6 s of clear near-field speech: a confident "Thank you." stays
    word = load("dont_know")[:int(0.7 * SR)]
    r = _guard("Thank you.", room(np.concatenate([sil(0.3), word, sil(0.3)])), avg_logprob=-0.2)
    assert r.text == "Thank you." and r.filtered is None, r
    # ... over 10 s of background conversation it is what Whisper says when it cannot make the
    # speech out, however confident the decoder is
    babble = room(far(np.concatenate([load("wander"), load("how_went")]), -18))
    for text in ("Thank you.", "Vielen Dank.", "Bye."):
        r = _guard(text, babble, avg_logprob=-0.2)
        assert r.text == "" and r.filtered == "hallucination_phrase", r
    # ... and over noise without speech (unchanged behaviour)
    hiss = room(sil(3.0), -40)
    assert _guard("Thank you.", hiss, avg_logprob=-0.2).filtered == "no_voiced_audio"
    # credits are never speech
    for text in ("Thanks for watching!", "Untertitel im Auftrag des ZDF, 2020", "Subtitles by the Amara.org community"):
        assert _guard(text, room(load("done_en")), avg_logprob=-0.1).filtered == "hallucination_phrase", text
    # real sentences over the same babble are not touched
    assert _guard("So, I'll tell you again.", babble, avg_logprob=-0.3).text == "So, I'll tell you again."


def test_streaming_transcriber_passes_the_client_prompt_for_the_leak_check():
    """Window prompts carry earlier text of the same utterance: only the client's own prompt may
    count as "leaked", or a user repeating themselves would lose words."""
    import asyncio

    from ort.stt import StreamingTranscriber, Transcript

    class Rec:
        def __init__(self):
            self.calls = []

        async def transcribe_full(self, pcm, language=None, prompt=None, partial=False, priority=None, stream=None,
                                  leak_prompt=True):
            self.calls.append({"prompt": prompt, "leak_prompt": leak_prompt, "partial": partial})
            return Transcript("add it to the cart " * (2 if len(pcm) > SR * 3 else 1))

        async def transcribe(self, pcm, language=None, prompt=None, **kw):
            return "x"

    async def run():
        stt = Rec()
        st = StreamingTranscriber(stt, prompt="ctx prompt", max_partial_s=2.0, keep_s=1.0)
        for _ in range(8):
            st.feed(np.zeros(SR, np.float32))
            await st.partial()
        return stt.calls
    calls = asyncio.run(run())
    assert calls and all(c["leak_prompt"] == "ctx prompt" for c in calls)
    assert any(c["prompt"] != "ctx prompt" for c in calls)      # frozen text was appended to the window prompt


# ====================================================================== protocol: what the client receives

class EvidenceDetector(FakeTurnDetector):
    """The energy fake, reporting scripted acoustic evidence the way ort.turn.TurnDetector does."""
    evidence: dict = {}
    discarded: list = []

    def feed(self, chunk):
        out = []
        for e in super().feed(chunk):
            extra = dict(self.evidence, seq=7) if e.type == "speech_stopped" else {}
            out.append(SimpleNamespace(type=e.type, audio_ms=e.audio_ms, **extra))
        return out

    def utterance_stats(self):
        return dict(self.evidence)

    def discard_level(self, seq):
        type(self).discarded.append(seq)


async def _one_utterance(text: str, evidence: dict, prompt: str | None = None, **cfg):
    EvidenceDetector.evidence, EvidenceDetector.discarded = evidence, []
    noise.reset_counters()
    stt = FakeSTT([text, text])
    eng = make_engine(stt=stt, turn_factory=lambda c: EvidenceDetector(c))
    async with running_app(eng, **cfg) as client:
        rt = await RT.connect(client)
        await rt.wait_for("session.created")
        tr = {"model": "gpt-4o-transcribe", "language": "en", **({"prompt": prompt} if prompt else {})}
        await rt.send({"type": "session.update", "session": {"type": "realtime", "audio": {"input": {
            "transcription": tr,
            "turn_detection": {"type": "server_vad", "silence_duration_ms": 200, "create_response": False}}}}})
        await rt.wait_for("session.updated")
        await rt.append(np.concatenate([silence(0.3), tone(0.8), silence(0.6)]))
        st = await rt.wait_for("input_audio_buffer.speech_started")
        sp = await rt.wait_for("input_audio_buffer.speech_stopped")
        comp = await rt.wait_for("conversation.item.input_audio_transcription.completed", timeout=5, from_start=True)
        assert comp["item_id"] == st["item_id"] == sp["item_id"]
        await rt.send({"type": "conversation.item.retrieve", "item_id": st["item_id"]})
        item = (await rt.wait_for("conversation.item.retrieved"))["item"]
        health = await (await client.get("/health")).json()
        failed = rt.of("conversation.item.input_audio_transcription.failed")
        await rt.close()
    return comp, item, health, failed


@pytest.mark.asyncio
@pytest.mark.parametrize("text", ["Transcribe only", "Transcribe only in English."])
async def test_client_sees_empty_transcript_for_prompt_leak(text):
    comp, item, health, failed = await _one_utterance(text, {"voiced_ms": 700, "level_db": -20.0, "ref_db": -20.0},
                                                      prompt=platform_prompt())
    assert comp["transcript"] == "" and comp["noise"] == {"reason": "prompt_leak"} and not failed
    assert item["content"][0]["transcript"] == ""
    assert health["noise"]["transcripts_suppressed"] == 1 and health["noise"]["suppressed_prompt_leak"] == 1
    assert EvidenceDetector.discarded == [7]          # the utterance no longer counts as the user's level


@pytest.mark.asyncio
@pytest.mark.parametrize("evidence", [
    {"voiced_ms": 96, "level_db": -21.0, "ref_db": -20.0},
    {"voiced_ms": 900, "level_db": -37.0, "ref_db": -20.0},
    {"voiced_ms": 7000, "level_db": -21.0, "ref_db": -20.0},
])
async def test_client_sees_empty_transcript_for_hallucinated_thank_you(evidence):
    comp, item, health, _ = await _one_utterance("Thank you.", evidence, prompt=platform_prompt())
    assert comp["transcript"] == "" and comp["noise"] == {"reason": "weak_audio"}
    assert item["content"][0]["transcript"] == ""
    assert health["noise"]["suppressed_weak_audio"] == 1 and health["noise"]["transcripts_suppressed"] == 1


@pytest.mark.asyncio
async def test_client_gets_a_clearly_spoken_thank_you():
    comp, item, health, _ = await _one_utterance("Thank you.", {"voiced_ms": 560, "level_db": -21.0, "ref_db": -20.0},
                                                 prompt=platform_prompt())
    assert comp["transcript"] == "Thank you." and "noise" not in comp
    assert item["content"][0]["transcript"] == "Thank you."
    assert health["noise"]["transcripts_suppressed"] == 0 and EvidenceDetector.discarded == []


@pytest.mark.asyncio
async def test_detector_without_evidence_keeps_thank_you_and_filter_can_be_switched_off():
    comp, _, _, _ = await _one_utterance("Thank you.", {}, prompt=platform_prompt())      # e.g. a third-party detector
    assert comp["transcript"] == "Thank you."
    comp, _, health, _ = await _one_utterance("Transcribe only", {"voiced_ms": 50}, prompt=platform_prompt(),
                                              noise_filter=False)
    assert comp["transcript"] == "Transcribe only" and "noise" not in comp
    assert health["noise"]["transcripts_suppressed"] == 0


@pytest.mark.asyncio
async def test_health_lists_noise_counters():
    async with running_app() as client:
        h = await (await client.get("/health")).json()
    for k in ("transcripts_suppressed", "suppressed_prompt_leak", "suppressed_stock_phrase", "suppressed_weak_audio",
              "gated_onsets", "gated_barge_ins", "gated_extensions", "short_barge_ins", "escapes", "turns",
              "stt_prompt_leak", "stt_hallucination_phrase"):
        assert isinstance(h["noise"][k], int), k


@pytest.mark.asyncio
@pytest.mark.parametrize("td", [{"primary_margin_db": "9"}, {"primary_gate": 1}, {"barge_in_min_speech_ms": []},
                                {"primary_escape_ms": float("inf")}])
async def test_gate_knobs_in_turn_detection_are_validated(td):
    async with running_app() as client:
        try:
            r = await client.post("/v1/realtime/client_secrets", json={"session": {"audio": {"input": {
                "turn_detection": {"type": "server_vad", **td}}}}})
        except ValueError:            # inf is not JSON
            return
        assert r.status == 400, await r.text()


# ====================================================================== primary-speaker gate (real Silero, CPU)

def det(cfg: dict | None = None, **defaults):
    from ort.turn import TurnDetector
    return TurnDetector(cfg or {"type": "server_vad"}, defaults=defaults or None)


def bystander(db: float, names=("stacky_st_probe", "annoyed")) -> np.ndarray:
    """Two utterances of somebody else, `db` below the level they were recorded at."""
    return far(np.concatenate([load(names[0]), sil(0.4), load(names[1])]), db)


def user_then(*parts: np.ndarray) -> tuple[np.ndarray, int]:
    """1 s of room, the user's first utterance, 3 s, then `parts`. Returns (audio, sample where parts begin)."""
    head = np.concatenate([sil(1), load("done_en"), sil(3)])
    return room(np.concatenate([head, *parts])), len(head)


def starts(ev, after_ms: int = 0):
    return [e for e in ev if e.type == "speech_started" and e.detected_ms > after_ms]


@needs_fixtures
@pytest.mark.parametrize("db", [-15, -20])
def test_bystander_talking_on_does_not_keep_the_turn_open(db):
    """The user finishes; somebody in the room, who started 0.3 s earlier, talks on for 10 s."""
    second = load("how_went")
    by = bystander(db)

    def run(td):
        x, n0 = user_then(second, sil(14))
        t2 = n0 + len(second)
        x[t2 - int(0.3 * SR):t2 - int(0.3 * SR) + len(by)] += by
        ev = feed(td, x)
        stop = [e for e in ev if e.type == "speech_stopped" and e.audio_ms > ms(t2) - 1500][0]
        return stop, ms(t2), ev
    td = det()
    stop, t2, ev = run(td)
    assert abs(stop.audio_ms - t2) <= 250, (stop.audio_ms, t2)            # the turn ends where the user stopped
    assert stop.detected_ms - t2 <= 800                                   # ... 500 ms of "silence" later
    assert td.stats["gated_extensions"] >= 1
    assert stop.level_db is not None and stop.voiced_ms > 1000 and stop.seq > 0
    # without the gate this is the bug from production: the turn stays open while they talk
    late, t2, _ = run(det(primary_gate=False))
    assert late.audio_ms - t2 >= 1400, (late.audio_ms, t2)


@needs_fixtures
def test_bystander_does_not_extend_the_very_first_turn():
    """No earlier utterance to compare with: the turn's own level is the reference."""
    first = load("how_went")
    by = bystander(-15)
    x = np.concatenate([sil(1), first, sil(14)])
    t = len(sil(1)) + len(first)
    x[t - int(0.3 * SR):t - int(0.3 * SR) + len(by)] += by
    td = det()
    stop = [e for e in feed(td, room(x)) if e.type == "speech_stopped" and e.audio_ms > ms(t) - 1500][0]
    assert abs(stop.audio_ms - ms(t)) <= 250
    off = [e for e in feed(det(primary_gate=False), room(x)) if e.type == "speech_stopped" and e.audio_ms > ms(t) - 1500][0]
    assert off.audio_ms - ms(t) >= 1400


@needs_fixtures
def test_semantic_vad_bystander_does_not_keep_the_turn_open():
    from ort.turn import SMART_TURN_PATH
    if not os.path.exists(SMART_TURN_PATH):
        pytest.skip("smart-turn model not downloaded")
    second = load("how_went")
    by = bystander(-15)
    x, n0 = user_then(second, sil(14))
    t2 = n0 + len(second)
    x[t2 - int(0.3 * SR):t2 - int(0.3 * SR) + len(by)] += by
    cfg = {"type": "semantic_vad", "eagerness": "low"}       # what the platform uses
    stop = [e for e in feed(det(cfg), x) if e.type == "speech_stopped" and e.audio_ms > ms(t2) - 1500][0]
    assert abs(stop.audio_ms - ms(t2)) <= 250, (stop.audio_ms, ms(t2))
    off = [e for e in feed(det(cfg, primary_gate=False), x) if e.type == "speech_stopped" and e.audio_ms > ms(t2) - 1500][0]
    assert off.audio_ms - ms(t2) >= 1400


@needs_fixtures
@pytest.mark.parametrize("names", [("blank", "probe_answer"), ("stacky_st_probe", "annoyed"), ("wander", "price_told")])
def test_bystander_alone_starts_no_turn(names):
    """After the user spoke once, 10 s of somebody else 20 dB down: short phrases never start a
    turn (escape off: none at all), where the detector without the gate starts several."""
    x, n0 = user_then(bystander(-20, names), sil(2))
    td = det(primary_escape_ms=0)
    assert starts(feed(td, x), ms(n0)) == []
    assert td.stats["gated_onsets"] >= 2 and td.stats["escapes"] == 0
    assert len(starts(feed(det(primary_gate=False), x), ms(n0))) >= 2
    # default escape: at most the one phrase that runs on for 2 s without a pause gets in, late and flagged
    ev = feed(det(), x)
    assert len(starts(ev, ms(n0))) <= 1
    assert all(e.escaped for e in ev if e.type == "speech_stopped" and e.audio_ms > ms(n0))


@needs_fixtures
def test_gate_is_off_before_the_user_has_spoken_and_when_disabled():
    quiet = room(np.concatenate([sil(1), gain(load("done_en"), -20), sil(2)]))
    td = det()
    assert td.gate_dbfs is None and td.primary_level_dbfs is None
    assert "speech_started" in types(feed(td, quiet))            # nothing to compare with: current behaviour
    for off in ({"primary_gate": False}, {"primary_margin_db": 0}):
        td = det(**off)
        x, n0 = user_then(bystander(-20), sil(2))
        assert starts(feed(td, x), ms(n0)) and td.gate_dbfs is None
    # the same knobs in the session's turn_detection override the server defaults
    td = det({"type": "server_vad", "primary_gate": False})
    x, n0 = user_then(bystander(-20), sil(2))
    assert starts(feed(td, x), ms(n0))


def _during_playback(sig: np.ndarray, mode: str, **defaults):
    """The user speaks once; then the assistant is talking (no echo in the mic: good AEC) while
    `sig` arrives. Returns (events during playback, detector, sample offset of sig in them)."""
    td = det(**defaults)
    feed(td, room(np.concatenate([sil(1), load("done_en"), sil(2)])))
    x = room(np.concatenate([sil(0.5), sig, sil(2)]), seed=3)
    if mode == "playing":
        td.set_playing(True)                       # coarse fallback, no reference audio
    else:
        td.push_playback(np.tile(load("think_de"), 6)[:len(x)], at_ms=td.position_ms)
    t0 = td.position_ms
    return feed(td, x), td, t0 + 500


@needs_fixtures
@pytest.mark.parametrize("mode", ["playing", "reference"])
def test_bystander_does_not_barge_in(mode):
    ev, td, _ = _during_playback(bystander(-20), mode)
    assert ev == [], [(e.type, e.audio_ms) for e in ev]
    assert td.stats["gated_barge_ins"] >= 1 and td.stats["gated_onsets"] == 0


@needs_fixtures
@pytest.mark.parametrize("mode", ["playing", "reference"])
@pytest.mark.parametrize("db", [0, -6])
def test_user_still_barges_in(mode, db):
    ev, td, onset = _during_playback(gain(load("how_went"), db), mode)
    st = starts(ev)
    assert st, "the user was not heard over the assistant"
    assert st[0].detected_ms - onset <= 450, (st[0].detected_ms, onset)      # ~260 ms (reference) / ~320 ms (fallback)
    assert st[0].audio_ms <= onset
    assert td.stats["gated_barge_ins"] == 0


@needs_fixtures
def test_a_short_sound_does_not_interrupt_the_assistant_but_starts_a_turn_otherwise():
    """~200 ms of speech-like sound at the user's level: a turn when nobody is talking (as before),
    not a reason to cut the assistant off."""
    u = load("how_went")
    k = int(np.argmax(np.convolve(np.abs(u), np.ones(3200), mode="valid")))      # its loudest 200 ms
    blip = u[k:k + 3200].copy()
    blip[:160] *= np.linspace(0, 1, 160)
    blip[-160:] *= np.linspace(1, 0, 160)
    td = det()
    feed(td, room(np.concatenate([sil(1), load("done_en"), sil(2)])))
    assert types(feed(td, room(np.concatenate([sil(0.5), blip, sil(1.5)]), seed=3))) == ["speech_started", "speech_stopped"]
    ev, td, _ = _during_playback(blip, "reference")
    assert ev == [] and td.stats["short_barge_ins"] == 1
    ev, td, _ = _during_playback(blip, "reference", barge_in_min_speech_ms=0)    # the knob
    assert types(ev) == ["speech_started", "speech_stopped"]


@needs_fixtures
def test_user_six_db_quieter_is_still_heard_in_full():
    u = load("done_en")
    x, n0 = user_then(gain(u, -6), sil(2))
    on = [e for e in feed(det(), x) if e.detected_ms > ms(n0)]
    off = [e for e in feed(det(primary_gate=False), x) if e.detected_ms > ms(n0)]
    assert [(e.type, e.audio_ms) for e in on] == [(e.type, e.audio_ms) for e in off]     # nothing gated, nothing late
    assert on[0].type == "speech_started" and on[0].audio_ms <= ms(n0) + 100
    assert on[-1].type == "speech_stopped" and on[-1].audio_ms >= ms(n0 + len(u)) - 150
    assert all(not e.escaped for e in on)


@needs_fixtures
def test_user_who_moved_away_is_heard_again_and_the_gate_follows_both_ways():
    from ort.turn import TurnDetector
    td: TurnDetector = det()
    feed(td, room(np.concatenate([sil(1), load("done_en"), sil(2), load("how_went"), sil(2)])))
    ref0 = td.primary_level_dbfs
    assert ref0 is not None and -24 < ref0 < -15
    # from now on 16 dB quieter (four times the distance): below the gate
    escaped = clean = None
    utts = ["wander", "stacky_st_probe", "price_told", "probe_answer", "annoyed", "blank", "rage_think", "went_part2",
            "stacky_talk_t_find", "wander", "stacky_st_probe"]
    for k, n in enumerate(utts):
        t0 = td.position_ms
        ev = feed(td, room(np.concatenate([sil(1), gain(load(n), -16), sil(2)]), seed=k))
        st = starts(ev)
        if escaped is None and any(e.escaped for e in ev if e.type == "speech_stopped"):
            escaped = k
            # heard late, but from the first word of that phrase: the turn's audio reaches back
            assert st[0].detected_ms - st[0].audio_ms >= 2000
        if st and st[0].detected_ms - (t0 + 1000) <= 400 and not any(e.escaped for e in ev if e.type == "speech_stopped"):
            clean = k
            break
    assert escaped is not None and escaped <= 2, "a sustained quiet phrase must get through"
    assert clean is not None and clean <= 9, "the gate must follow the user down"
    assert td.primary_level_dbfs < ref0 - 9 and td.stats["escapes"] >= 3
    # ... and the moment they are back at the microphone the reference is where it was
    feed(td, room(np.concatenate([sil(1), load("no_poster"), sil(2)])))
    assert abs(td.primary_level_dbfs - ref0) <= 3.0, (td.primary_level_dbfs, ref0)
    x = room(np.concatenate([sil(1), bystander(-20, ("blank", "probe_answer")), sil(2)]))
    td.gate_escape_ms = 0
    assert starts(feed(td, x)) == []


@needs_fixtures
def test_noise_utterance_is_taken_out_of_the_reference():
    td = det()
    ev = feed(td, room(np.concatenate([sil(1), load("done_en"), sil(2)])))
    seqs = [e.seq for e in ev if e.type == "speech_stopped" and e.seq]
    assert seqs and td.primary_level_dbfs is not None
    for s in seqs:
        td.discard_level(s)
    td.discard_level(0)
    td.discard_level(12345)
    assert td.primary_level_dbfs is None and td.gate_dbfs is None
    # the reference survives reset() (input_audio_buffer.clear): same person, same microphone
    feed(td, room(np.concatenate([sil(1), load("done_en"), sil(2)])))
    ref = td.primary_level_dbfs
    td.reset()
    assert td.primary_level_dbfs == ref


def test_reference_bookkeeping():
    """_record_level without audio: strong / weak / escaped / ignored."""
    td = det()
    assert td._record_level(-20.0, False) and td.primary_level_dbfs == -20.0          # the first one always counts
    assert td._record_level(-26.0, False) and td.primary_level_dbfs == -23.0          # within the margin: counts
    assert td._record_level(-40.0, False) == 0 and td.primary_level_dbfs == -23.0     # in on a peak only: ignored
    ref = td.primary_level_dbfs
    for _ in range(3):                                                                # sustained quiet speech
        assert td._record_level(-40.0, True)
    assert ref - 12 <= td.primary_level_dbfs < ref                                    # moves, by at most the margin a step
    for _ in range(6):
        td._record_level(-40.0, True)
    low = td.primary_level_dbfs
    assert low < ref - 15                                                             # ... and gets there
    assert td._record_level(-21.0, False) and abs(td.primary_level_dbfs - (-21.0)) <= 2.0   # the user is back: quiet entries gone
    assert td.gate_dbfs == pytest.approx(td.primary_level_dbfs - 10.0)
    td2 = det(primary_ceiling_dbfs=-30.0)
    td2._record_level(-8.0, False)
    assert td2.gate_dbfs == -30.0                                                     # never above the ceiling


# ====================================================================== session + real detector

@needs_fixtures
@pytest.mark.asyncio
async def test_late_start_still_transcribes_the_whole_phrase():
    """A quiet, sustained phrase is let through 2 s in (escape): the session must still hold its
    beginning (it normally keeps 1 s before speech) and hand the STT all of it; the detector's
    gate counters show up in /health."""
    from ort.audio import resample
    from ort.turn import TurnDetector
    noise.reset_counters()
    stt = FakeSTT(["first", "second", "third", "fourth"])
    eng = make_engine(stt=stt, turn_factory=lambda c: TurnDetector(c))
    x16 = room(np.concatenate([sil(1), load("done_en"), sil(2.5), gain(load("probe_answer"), -16), sil(2.5)]))
    async with running_app(eng) as client:
        rt = await RT.connect(client)
        await rt.wait_for("session.created")
        await rt.send({"type": "session.update", "session": {"type": "realtime", "audio": {"input": {
            "transcription": {"model": "whisper-1", "language": "en"},
            "turn_detection": {"type": "server_vad", "create_response": False}}}}})
        await rt.wait_for("session.updated")
        await rt.append(resample(x16, SR, 24000), chunk_ms=100)
        await rt.send({"type": "input_audio_buffer.clear"})        # answered once all appended audio went through the detector
        await rt.wait_for("input_audio_buffer.cleared", timeout=60)
        st, sp = rt.of("input_audio_buffer.speech_started"), rt.of("input_audio_buffer.speech_stopped")
        assert len(st) == len(sp) >= 2
        assert await wait_until(lambda: len(rt.of("conversation.item.input_audio_transcription.completed")) == len(sp))
        late_start, late_stop = st[-1], sp[-1]
        span_ms = late_stop["audio_end_ms"] - late_start["audio_start_ms"]
        assert span_ms >= 3000
        health = await (await client.get("/health")).json()
        await rt.close()
    got_ms = stt.calls[-1]["samples"] * 1000 // SR
    assert span_ms - 100 <= got_ms <= span_ms + 400, (got_ms, span_ms)       # + the 200 ms tail kept for STT
    assert health["noise"]["escapes"] >= 1 and health["noise"]["turns"] >= 2
