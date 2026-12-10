"""Turn detection with OpenAI Realtime semantics.

turn_detection config (the realtime `turn_detection` object; None = manual, no events):
  {"type": "server_vad", "threshold": 0.5, "prefix_padding_ms": 300, "silence_duration_ms": 500}
  {"type": "semantic_vad", "eagerness": "low"|"medium"|"high"|"auto"}
Extra (non-OpenAI) knobs accepted in the same dict: min_speech_ms (default 160),
pause_ms (semantic_vad first-check pause, default 200), energy_floor_dbfs (default -60).

speech_started.audio_ms = speech onset minus prefix_padding_ms (like OpenAI's audio_start_ms).
speech_stopped.audio_ms = end of speech, before the trailing silence (DESIGN contract).

semantic_vad: Silero decides speech presence; after a short pause (~200 ms) smart-turn v3
scores P(turn complete) on the utterance audio (last <= 8 s). Confident "complete" ends the turn
after ~0.2-0.6 s of silence depending on eagerness; "incomplete" waits up to the eagerness'
max timeout (low 8 s, medium/auto 4 s, high 2 s), re-scoring as the pause grows.

Robustness: a speech onset must accumulate `min_speech_ms` of voiced frames (tolerating short
gaps) before speech_started fires, so clicks/coughs don't barge in; Silero hysteresis
(on >= threshold, off < threshold - 0.15); frames below an energy floor never count as speech;
after a pause, resuming speech needs 2 voiced frames. NaN/inf input is zeroed; DC offset never
counts as energy.

Ambient noise (non-OpenAI, `onset_snr_db`, default 9): the level floor (20th percentile of the last
~3 s outside speech) is tracked; an onset must be `onset_snr_db` above it, and inside a turn a
frame no louder than floor + 5 dB is not speech. Steady babble / TV noise therefore neither
starts a turn nor keeps one open after the user stops.

Echo (assistant audio leaking into the mic, no / poor client AEC): the protocol layer calls
`push_playback(pcm, at_ms, sr)` with what is being played and `clear_playback()` on flush; see
`EchoGate`. `set_playing(True)` is a coarse fallback when no reference is available.
`set_transcript_hint(text)` lets semantic_vad use the (speculative) transcript as a lexical cue.

Bystanders (primary-speaker gate, non-OpenAI): other people talking in the room are speech to
Silero and, being intermittent, also stand out from the noise floor. What sets them apart from the
user at the microphone is level. The detector therefore keeps the level of the user's confirmed
utterances (90th percentile of ~100 ms frame levels per utterance; the reference is the median of
the last 8 utterances of >= 480 ms that count, see `_record_level`, so it follows the user slowly
in both directions and one odd utterance does not move it) and, once at least one exists,
speech-like audio only counts when it comes within `primary_margin_db` (default 10) of it:

* an onset whose level (loudest ~100 ms; second loudest of the last ~500 ms once it is longer)
  stays below the gate starts no turn, so it cannot barge in either. The candidate is held, not
  dropped: a soft start that becomes loud enough starts the turn a little later with all of
  its audio, and a turn that starts within a second of a gated segment takes that segment's
  audio along (up to 3 s), so a user's soft first words still reach the transcript.
* inside a turn, frames with no gate-level energy in the last ~320 ms are not speech: a bystander
  who talks on after the user has finished neither extends the turn nor resets the end-of-turn
  timer. Here the reference is the turn's own level once it holds 480 ms of speech (the same
  person at the same distance, and available in the very first turn).
* escape: quiet speech that goes on for `primary_escape_ms` (default 2000) without a 100 ms gap
  starts a turn anyway and feeds the reference (by at most the margin per utterance), so a user
  who moved away from the microphone is heard, at first only for longer phrases, and the gate
  follows them within about five such turns. To extend a turn or to interrupt the assistant the
  quiet speech must last twice as long. As soon as the user speaks at their earlier level again,
  everything quieter that had entered the reference is dropped: bystanders chatting while the
  user is silent can erode the gate, but only until the user's next utterance.
* `primary_ceiling_dbfs` (default -24) bounds the gate from above: speech louder than that
  always counts, however loud the user was before.

Before any confirmed utterance the behaviour is unchanged (except inside a turn, see above). The
session drops an utterance from the reference when its transcript turned out to be noise
(`discard_level`). While the assistant is audible (playback reference, or `set_playing`) an onset
additionally needs the microphone to have held speech-like audio for `barge_in_min_speech_ms`
(default 250) without a gap. The voiced audio needed stays `min_speech_ms`, and the run is measured
before echo gating, so a user talking over the assistant's echo, where the echo gate already
removes some of their frames, is not penalised twice. Defaults come from the server
configuration (`ORT_PRIMARY_*`, `ORT_BARGE_IN_MIN_SPEECH_MS`); the same keys in the turn_detection
object override them per session. `stats` counts what was gated.
"""
from __future__ import annotations

import logging
import os
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Literal

import numpy as np

from collections import deque

from . import noise
from .audio import RingBuffer, resample, sanitize
from .vad import FRAME, SR, VAD

log = logging.getLogger("ort.turn")

FRAME_MS = FRAME * 1000 // SR  # 32
_HERE = os.path.dirname(os.path.abspath(__file__))
SMART_TURN_PATH = os.environ.get(
    "ORT_SMART_TURN", os.path.join(os.path.dirname(_HERE), "models", "smart-turn-v3", "smart-turn-v3.2-cpu.onnx"))

# a transcript ending in one of these (or in ',' / '...') is not a finished turn, whatever the prosody
_CONTINUE = set("""
to the a an and but or of for with in on at by from into about than as my your our their his her its this
that these those is are was were be been am because so if which who whose when while where then like um uh
er erm hmm could would should can will shall might must i we you they he she it just really very also not
und oder aber der die das den dem des ein eine einen einem zu mit für von im am ich wir weil dass wenn also ähm äh
y o pero el la los las un una unos de del para con que porque si mi tu su eh este esta
et ou mais le les une des du pour avec parce si mon ma mes ton ta euh ce cette je nous vous il elle
""".split())

# ... and these even when Whisper put a full stop after them ("I'd like to.")
_CONTINUE_STRONG = set("""
to the a an and but or of for with from into about than my your our their because if which whose um uh er erm
und oder aber der die das den dem ein eine einen einem zu mit für von weil dass ähm äh
y o pero el la los las un una de del para con porque mi tu su eh et ou mais le les une des du pour avec parce euh
""".split())

EAGERNESS = {
    #          complete_wait_ms, extra_ms_if_unsure, max_timeout_ms
    "high": (200, 300, 2000),
    "medium": (380, 600, 4000),
    "low": (650, 1200, 8000),
}


# Primary-speaker gate / barge-in defaults; the server passes its configuration as `defaults`.
GATE_DEFAULTS = {
    "primary_gate": True,               # False: no level gating at all
    "primary_margin_db": 10.0,          # speech must come within this of the user's usual level
    "primary_escape_ms": 2000,          # quieter speech counts once it lasted this long (0: never)
    "primary_ceiling_dbfs": -24.0,      # the gate is never above this level
    "barge_in_min_speech_ms": 250,      # voiced audio needed to interrupt the assistant
}
LEVEL_WINDOW = 8                        # utterances behind the reference level
LEVEL_MIN_VOICED_MS = 480               # shorter utterances say too little about the user's level
HOLD_FRAMES = 10                        # ~320 ms: gate-level energy this recently keeps speech "primary"
LOOKBACK_GAP = SR                       # a turn starting within 1 s of a gated segment takes that audio along
LOOKBACK_MAX = 3 * SR                   # ... up to this much


@dataclass
class TurnEvent:
    type: Literal["speech_started", "speech_stopped"]
    audio_ms: int                       # position in the input stream (ms since reset)
    detected_ms: int = 0                # stream position when the event was decided
    p_complete: float | None = None     # semantic_vad: smart-turn score at the stop decision
    audio: np.ndarray | None = field(default=None, repr=False)  # speech_stopped: utterance (16 kHz)
    # speech_stopped: acoustic evidence for this utterance (primary-speaker gate, noise filter)
    voiced_ms: int | None = None        # audio counted as the user's speech
    level_db: float | None = None       # its level (dBFS; 90th percentile of ~100 ms frame levels)
    ref_db: float | None = None         # the user's usual level before this utterance (None: not known yet)
    escaped: bool = False               # started below the gate, let through for being sustained
    seq: int = 0                        # id for discard_level() when > 0 (the utterance fed the reference)


class SmartTurn:
    """smart-turn v3 ONNX: P(turn complete) from the last <= 8 s of 16 kHz audio."""
    _sess = None
    _fe = None
    _lock = threading.Lock()

    def __init__(self, path: str = SMART_TURN_PATH, threads: int = 4):
        with SmartTurn._lock:
            if SmartTurn._sess is None:
                import onnxruntime as ort
                from transformers import WhisperFeatureExtractor
                so = ort.SessionOptions()
                so.intra_op_num_threads = threads
                so.inter_op_num_threads = 1
                so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                so.log_severity_level = 3
                SmartTurn._sess = ort.InferenceSession(path, sess_options=so, providers=["CPUExecutionProvider"])
                SmartTurn._fe = WhisperFeatureExtractor(chunk_length=8)
        self.sess, self.fe = SmartTurn._sess, SmartTurn._fe
        self.last_ms = 0.0

    def predict(self, audio16k: np.ndarray) -> float:
        t = time.perf_counter()
        a = np.asarray(audio16k, dtype=np.float32)[-8 * SR:]
        f = self.fe(a, sampling_rate=SR, return_tensors="np", padding="max_length",
                    max_length=8 * SR, truncation=True, do_normalize=True).input_features.astype(np.float32)
        p = float(self.sess.run(None, {"input_features": f})[0].reshape(-1)[0])
        self.last_ms = (time.perf_counter() - t) * 1000
        return p


class EchoGate:
    """Keeps assistant playback (echo) from barging in when the client has no / poor AEC.

    The protocol layer tells the detector what is being played (`push_playback`: reference
    audio on the input timeline). Per 32 ms frame and per band (16 log-spaced bands, 150 Hz -
    6 kHz) the echo the mic could contain is predicted as coupling(band) x max of the
    reference power over the echo window (acoustic delay + reverb tail, decaying 2 dB/frame).
    A frame whose energy is mostly explained by that prediction (< 50 % of its power above
    `margin_db` over it) is echo: its speech probability is zeroed, so it can neither start
    a turn nor extend one. A user talking over the echo puts energy where the prediction has
    none and still barges in.

    Self-calibrating and robust to an unknown delay: until enough playback was heard the
    echo window spans every delay up to `max_delay_ms` and the coupling prior is 0 dB (the
    echo is assumed as loud as the reference). Every 0.5 s the delay is re-estimated by
    correlating mic and reference frame energies, and the per-band coupling is set to the
    90th percentile of mic/predicted ratios over the last 3 s of echo-only frames, so a
    well-cancelled mic (good browser AEC) quickly ends up with ~no gating at all.
    Coupling and delay persist across responses (same room, same device).
    """
    NB = 16
    HIST = 94                      # ~3 s of frames for delay / coupling estimation

    def __init__(self, max_delay_ms: int = 600, tail_ms: int = 300, margin_db: float = 4.5,
                 explained: float = 0.5, prior_db: float = -10.0):
        f = np.fft.rfftfreq(FRAME, 1 / SR)
        edges = np.geomspace(150, 6000, self.NB + 1)
        self._bins = [np.flatnonzero((f >= a) & (f < b)) for a, b in zip(edges[:-1], edges[1:])]
        self._win = np.hanning(FRAME).astype(np.float32)
        self.dmax = max(1, int(round(max_delay_ms / FRAME_MS)))
        self.tail = max(1, int(round(tail_ms / FRAME_MS)))
        self.margin = 10 ** (margin_db / 10)
        self.explained = explained
        self._decay = 10 ** (-2.0 / 10)          # 2 dB per frame reverb decay (conservative)
        self._lock = threading.Lock()
        self.log_h = np.full(self.NB, prior_db * np.log(10) / 10)   # log coupling mic/ref per band
        self.calibrated = False
        self.delay: int | None = None            # frames (>= -1), None = unknown
        self.gated = 0                           # frames gated as echo (stats)
        self.last_corr = 0.0
        self.reset_timeline()

    def reset_timeline(self) -> None:
        with self._lock:
            self._ref: dict[int, np.ndarray] = {}     # frame index -> reference samples
            self._refp: dict[int, np.ndarray] = {}    # frame index -> band powers (cache)
            self._last_ref = -10 ** 9                 # last frame index holding reference audio
        self._hm = np.zeros((self.HIST, self.NB))     # mic band powers of echo-only frames
        self._hi = np.full(self.HIST, -1, np.int64)   # their frame indices
        self._hn = 0
        self._since_est = 0

    # ---- reference side (called from the protocol thread)
    def push(self, x16k: np.ndarray, start_sample: int) -> None:
        x = np.asarray(x16k, np.float32).ravel()
        if not len(x):
            return
        with self._lock:
            pos, k = int(start_sample), 0
            while k < len(x):
                j, off = divmod(pos, FRAME)
                n = min(FRAME - off, len(x) - k)
                buf = self._ref.get(j)
                if buf is None:
                    buf = self._ref[j] = np.zeros(FRAME, np.float32)
                buf[off:off + n] += x[k:k + n]
                self._refp.pop(j, None)
                pos += n
                k += n
            self._last_ref = max(self._last_ref, (pos - 1) // FRAME)

    def clear(self, from_sample: int) -> None:
        """Playback stopped at `from_sample`: forget reference audio after it (what was
        already played keeps its reverb tail)."""
        j0, off = divmod(int(from_sample), FRAME)
        with self._lock:
            for j in [j for j in self._ref if j >= j0]:
                if j == j0 and off:
                    self._ref[j][off:] = 0
                    self._refp.pop(j, None)
                else:
                    del self._ref[j]
                    self._refp.pop(j, None)
            self._last_ref = max([j for j in self._ref] or [-10 ** 9])

    def prune(self, i: int) -> None:
        """Forget reference audio that no frame from mic frame `i` on can need any more: older than
        the echo window of `i` and of the frames still held for delay / coupling estimation.
        Without it every played frame (2 kB per 32 ms) stayed for the life of the session."""
        n = min(self._hn, self.HIST)
        oldest = int(self._hi[:n].min()) if n else i
        lo = min(i, oldest) - self.dmax - self.tail - 4
        with self._lock:
            for j in [j for j in self._ref if j < lo]:
                del self._ref[j]
                self._refp.pop(j, None)

    def active(self, i: int) -> bool:
        """Could frame i contain echo (reference played within the echo window)?"""
        return self._ref and i - self._last_ref <= self.dmax + self.tail + 1

    # ---- mic side (called from TurnDetector.feed)
    def _bandpow(self, frame: np.ndarray) -> np.ndarray:
        sp = np.abs(np.fft.rfft(frame * self._win)) ** 2
        return np.array([sp[b].sum() for b in self._bins]) / FRAME

    def _ref_matrix(self, lo: int, hi: int) -> np.ndarray:
        """Band powers of reference frames lo..hi (inclusive); zeros where nothing played."""
        out = np.zeros((hi - lo + 1, self.NB))
        with self._lock:
            for j in range(lo, hi + 1):
                if j in self._ref:
                    p = self._refp.get(j)
                    if p is None:
                        p = self._refp[j] = self._bandpow(self._ref[j])
                    out[j - lo] = p
        return out

    def _weights(self, delay: int | None):
        """(first lag, weights): echo of frame i ~ max_k w[k] * R[i - lag0 - k]."""
        if delay is None:
            return -1, np.ones(self.dmax + self.tail + 2)
        w = np.concatenate([[1.0, 1.0], self._decay ** np.arange(1, self.tail + 1)])
        return delay - 1, w

    def _predict(self, idx: np.ndarray, delay: int | None) -> np.ndarray:
        lag0, w = self._weights(delay)
        lo = int(idx.min()) - lag0 - len(w) + 1
        hi = int(idx.max()) - lag0
        R = self._ref_matrix(lo, hi)
        E = np.zeros((len(idx), self.NB))
        for k, wk in enumerate(w):
            E = np.maximum(E, wk * R[idx - lag0 - k - lo])
        return E

    def is_echo(self, i: int, frame: np.ndarray, learn: bool, strict: bool = False) -> bool:
        """True if frame i is (almost) fully explained by echo. strict=True (the user already has
        the floor) only gates frames with < 20 % unexplained power, so soft syllables survive."""
        pm = self._bandpow(frame)
        e = self._predict(np.array([i]), self.delay)[0]
        if e.sum() <= 1e-12:
            return False
        if learn:
            k = self._hn % self.HIST
            self._hm[k], self._hi[k] = pm, i
            self._hn += 1
            self._since_est += 1
            if self._since_est >= (16 if self.calibrated else 8):
                self._since_est = 0
                self._estimate()
        pred = self.margin * np.exp(self.log_h) * e
        excess = np.maximum(0.0, pm - pred).sum() / (pm.sum() + 1e-12)
        echo = excess < (0.2 if strict else self.explained)
        self.gated += int(echo)
        return echo

    def _estimate(self) -> None:
        n = min(self._hn, self.HIST)
        idx, pm = self._hi[:n], self._hm[:n]
        # delay: correlate mic frame energy with reference energy at each candidate lag
        lm = np.log(pm.sum(1) + 1e-10)
        R = self._ref_matrix(int(idx.min()) - self.dmax, int(idx.max()) + 1)
        lr_all = np.log(R.sum(1) + 1e-10)
        best, best_c = None, 0.0
        for d in range(-1, self.dmax + 1):
            lr = lr_all[idx - d - (int(idx.min()) - self.dmax)]
            if lr.std() < 1e-3 or lm.std() < 1e-3:
                continue
            c = float(np.corrcoef(lm, lr)[0, 1])
            if c > best_c:
                best, best_c = d, c
        if best is not None and best_c >= 0.5:
            self.delay = best
        # coupling: a high percentile of mic / predicted echo per band when the mic clearly
        # follows the reference (echo dominates); a low one when it doesn't (the mic holds
        # something else, e.g. the user talking over a well-cancelled echo)
        q = 10 + 80 * float(np.clip((best_c - 0.3) / 0.3, 0.0, 1.0))
        self.last_corr = best_c
        E = self._predict(idx, self.delay)
        ratio = np.log(pm + 1e-12) - np.log(E + 1e-12)
        new = self.log_h.copy()
        for b in range(self.NB):
            # only frames where the reference is loud in this band: elsewhere mic noise over a
            # tiny prediction would inflate the coupling (and such frames are never speech)
            ok = E[:, b] > max(1e-10, float(np.percentile(E[:, b], 50)))
            if ok.sum() >= 8:
                new[b] = np.percentile(ratio[ok, b], q)
        new = np.minimum(new, np.log(10.0))       # echo louder than +10 dB over reference: implausible
        self.log_h = new if not self.calibrated else 0.5 * self.log_h + 0.5 * new
        self.calibrated = True


class TurnDetector:
    def __init__(self, cfg: dict | None = None, on_pause: Callable | None = None,
                 history_s: float = 120.0, defaults: dict | None = None):
        self.defaults = {**GATE_DEFAULTS, **{k: v for k, v in (defaults or {}).items() if v is not None}}
        # the user's level in this session: survives reset() (same person, room and microphone)
        self._levels: deque = deque(maxlen=2 * LEVEL_WINDOW)  # (seq, dB, strong) of confirmed utterances
        self._levels_lock = threading.Lock()
        self._seq = 0
        self.stats = {"gated_onsets": 0, "gated_barge_ins": 0, "gated_extensions": 0, "short_barge_ins": 0,
                      "escapes": 0, "turns": 0}
        self.vad = VAD()
        self.ring = RingBuffer(int(history_s * SR))
        self.on_pause = on_pause   # on_pause(audio16k, start_ms, end_ms) at the first ~200 ms pause
        self._smart: SmartTurn | None = None
        self.last_utterance: np.ndarray | None = None
        self.echo = EchoGate()
        self.playing = False       # coarse fallback when no reference audio is pushed
        self.update(cfg)
        self.reset()

    # ---------------- config ----------------
    def update(self, cfg: dict | None) -> None:
        cfg = dict(cfg or {})
        t = cfg.get("type")
        self.mode = t if t in ("server_vad", "semantic_vad") else None
        self.threshold = float(cfg.get("threshold") or 0.5)
        self.neg_threshold = max(0.05, self.threshold - 0.15)
        pp = cfg.get("prefix_padding_ms")
        self.prefix_padding_ms = int(300 if pp is None else pp)
        sd = cfg.get("silence_duration_ms")
        self.silence_duration_ms = int(500 if sd is None else sd)
        e = (cfg.get("eagerness") or "auto").lower()
        self.eagerness = "medium" if e not in EAGERNESS else e
        self.min_speech_ms = int(cfg.get("min_speech_ms") or 160)
        self.pause_ms = int(cfg.get("pause_ms") or 200)
        self.energy_floor = 10 ** (float(cfg.get("energy_floor_dbfs") or -60) / 20)
        sn = cfg.get("onset_snr_db")
        self.onset_snr_db = float(9.0 if sn is None else sn)

        def knob(k):
            v = cfg.get(k)
            return self.defaults[k] if v is None else v
        self.gate_on = bool(knob("primary_gate"))
        self.gate_margin_db = max(0.0, float(knob("primary_margin_db")))
        self.gate_escape_ms = max(0, int(knob("primary_escape_ms")))
        self.gate_ceiling_db = float(knob("primary_ceiling_dbfs"))
        self.barge_in_min_ms = max(0, int(knob("barge_in_min_speech_ms")))
        self.cfg = cfg
        if self.mode == "semantic_vad" and self._smart is None:
            self._smart = SmartTurn()

    def reset(self) -> None:
        """Forget all state and restart the timeline at 0 (e.g. input_audio_buffer.clear)."""
        self.vad.reset()
        self.ring.clear()
        self.echo.reset_timeline()
        self._pending = np.zeros(0, np.float32)
        self._frame_i = 0
        self._pruned_at = 0
        self._lvl = deque(maxlen=94)      # frame levels (dB, DC removed) outside speech, ~3 s
        self._floor_db = -200.0
        self._pow = self._pow_s = 0.0
        self._p3 = deque(maxlen=3)        # last frame powers: ~100 ms level for the primary-speaker gate
        self._lvl3 = -200.0
        self._hold = deque(maxlen=HOLD_FRAMES)
        self._assistant = False           # assistant audible at this frame (echo reference / set_playing)
        self._raw_start = None            # start of the current run of speech-like frames, before echo gating
        self._raw_end = 0
        self._raw_gap = 0
        self._gated_span = None           # (start, end) samples of the last onset held back by the gate
        self._idle()
        self.in_speech = False

    def _idle(self):
        self.in_speech = False
        self._cand_start = None      # sample index of candidate onset
        self._cand_voiced = 0
        self._cand_gap = 0
        self._cand_pow = 0.0
        self._cand_peak = -200.0     # loudest ~100 ms of the candidate (dB)
        self._cand_held = False      # long enough, but below the primary-speaker gate so far
        self._cand_short = False     # long enough to start a turn, not (yet) to interrupt the assistant
        self._cand_assistant = False
        self._cand_lv: list[float] = []
        self._gated_span = None
        self._utt_lv: list[float] = []   # ~100 ms levels of the frames counted as speech in this turn
        self._utt_escaped = False
        self._own_db = None          # level of this turn so far (its own reference once long enough)
        self._own_n = 0
        self._q_voiced = 0           # in a turn: run of speech-like frames below the gate ...
        self._q_gap = 0
        self._q_escaped = False      # ... that lasted long enough to count
        self._voiced = False
        self._utt_start = 0
        self._speech_start = 0
        self._last_speech_end = 0    # sample index
        self._resume = 0
        self._paused_fired = False
        self._p_complete = None
        self._next_eval = None
        self._required_ms = None
        self._hint_incomplete = self._hint_complete = False

    # ---------------- helpers ----------------
    @property
    def paused(self) -> bool:
        """True between an on_pause hint and the user either resuming or the turn ending."""
        return self._paused_fired

    @property
    def position_ms(self) -> int:
        return self.ring.total * 1000 // SR

    def _ms(self, samples: int) -> int:
        return samples * 1000 // SR

    def _utterance(self, end_sample: int) -> np.ndarray:
        tail = min(int(0.12 * SR), max(0, self.ring.total - end_sample))
        return self.ring.read(self._utt_start, end_sample + tail)

    def utterance_audio(self) -> np.ndarray:
        """Audio of the current (or last) utterance incl. prefix padding, 16 kHz."""
        if self.in_speech:
            return self._utterance(self._last_speech_end)
        return self.last_utterance if self.last_utterance is not None else np.zeros(0, np.float32)

    def _required_silence(self, p: float) -> int:
        cw, extra, mx = EAGERNESS[self.eagerness]
        if p >= 0.5:
            unsure = (0.9 - min(p, 0.9)) / 0.4          # 0 when p >= 0.9, 1 at p = 0.5
            return int(cw + unsure * extra)
        return int(mx * (0.5 + (0.5 - p)))              # p=0 -> max timeout, p->0.5 -> half

    # ---------------- echo / playback (barge-in protection without client AEC) ----------------
    def push_playback(self, pcm: np.ndarray, at_ms: int | None = None, sr: int = SR) -> None:
        """Tell the detector which assistant audio reaches the speaker, so its echo in the mic
        cannot barge in (see `EchoGate`). `pcm`: float32 mono at `sr` (e.g. the 24 kHz TTS
        chunk as it is sent). `at_ms`: when its first sample is played, on this detector's
        input timeline (`position_ms` basis; may lie in the future for buffered audio);
        default: now. Acoustic / jitter delays up to ~600 ms on top are estimated. Thread-safe."""
        x = sanitize(np.asarray(pcm, np.float32).ravel())
        if sr != SR:
            x = resample(x, sr, SR)
        start = self.ring.total if at_ms is None else int(at_ms) * SR // 1000
        self.echo.push(x, start)

    def clear_playback(self, at_ms: int | None = None) -> None:
        """Playback was stopped / flushed (barge-in, output_audio_buffer.clear) at `at_ms`
        (default now): reference audio scheduled after that is forgotten."""
        self.echo.clear(self.ring.total if at_ms is None else int(at_ms) * SR // 1000)

    def set_playing(self, playing: bool) -> None:
        """Coarse fallback when reference audio can't be provided: while True, speech onsets need
        a higher Silero threshold (+0.15) and twice min_speech_ms. Prefer push_playback()."""
        self.playing = bool(playing)

    def set_transcript_hint(self, text: str | None) -> None:
        """Optional lexical cue for semantic_vad: the transcript of the current utterance so far
        (e.g. the speculative STT result at the pause, or the streaming hypothesis). If it ends
        mid-phrase ("I'd like to", "and the", "um", trailing ',' / '...') the turn is treated as
        incomplete (P(complete) <= 0.3) even when smart-turn's prosody score says otherwise; a
        question or a short stand-alone answer ("Yes.", "Five.") counts as complete (>= 0.8).
        Re-scores immediately. Cleared automatically when the user resumes or the turn ends."""
        t = (text or "").strip()
        words = re.sub(r"[^\w\s']", " ", t).lower().split()
        last = words[-1] if words else ""
        inc = bool(t) and (t.endswith((",", "...", "…", "-", "–"))
                           or (last in _CONTINUE and not t.endswith(("?", "!", ".")))
                           or (last in _CONTINUE_STRONG and not t.endswith(("?", "!"))))  # Whisper adds '.'
        # a question, or a short stand-alone answer ("Yes.", "Five.", "No thanks"), is complete
        comp = bool(t) and not inc and (t.endswith(("?", "!")) or len(words) <= 3)
        self._hint_incomplete, self._hint_complete = inc, comp
        if self.in_speech and (inc or comp):
            self._next_eval = None        # re-score at the next frame

    @property
    def noise_floor_dbfs(self) -> float:
        return self._floor_db

    # ---------------- primary-speaker gate ----------------
    @property
    def primary_level_dbfs(self) -> float | None:
        """The user's usual speech level in this session (median over the last confirmed
        utterances), or None before the first one."""
        with self._levels_lock:
            return self._median(list(self._levels))

    @staticmethod
    def _median(entries: list) -> float | None:
        return float(np.median([e[1] for e in entries[-LEVEL_WINDOW:]])) if entries else None

    def _record_level(self, lvl: float, escaped: bool) -> int:
        """Let a finished utterance (>= 480 ms of speech at 90th-percentile level `lvl`) shape the
        reference. Returns its id for `discard_level`, 0 when it does not count.

        * At the level the user has been speaking at ("strong": within the margin of the median
          of earlier strong utterances; the first one always is): it counts, and whatever quieter
          speech had crept into the reference since is forgotten. The user is evidently still
          there, so those were bystanders (or the user came back to the microphone).
        * Quieter, but it passed the gate as it stands now: it counts ("weak").
        * Below the gate, let through for being sustained (escape): counts as weak, at no less
          than the gate level, so the reference follows a user who moved away within a few
          utterances while a single bystander moves it by nothing.
        * Below the gate, in on a loud moment only: says nothing about the user."""
        m = self.gate_margin_db
        with self._levels_lock:
            entries = list(self._levels)
            ref = self._median(entries)
            sref = self._median([e for e in entries if e[2]])
            strong = sref is None or lvl >= sref - m
            if not strong and self.gate_on and m > 0 and lvl < min(ref - m, self.gate_ceiling_db):
                if not escaped:
                    return 0
                lvl = ref - m
            if strong:
                for e in [e for e in entries if not e[2]]:
                    self._levels.remove(e)
            self._seq += 1
            self._levels.append((self._seq, lvl, strong))
            return self._seq

    @property
    def gate_dbfs(self) -> float | None:
        """Level speech-like audio must reach to count as the user (None: gate inactive)."""
        if not self.gate_on or self.gate_margin_db <= 0:
            return None
        ref = self.primary_level_dbfs
        if ref is None:
            return None
        return min(ref - self.gate_margin_db, self.gate_ceiling_db)

    def discard_level(self, seq: int) -> None:
        """The utterance with this `TurnEvent.seq` was not the user after all (its transcript was
        noise): take it out of the reference level. Thread-safe."""
        if not seq:
            return
        with self._levels_lock:
            for e in [e for e in self._levels if e[0] == seq]:
                self._levels.remove(e)       # (if it had displaced quieter entries, those stay gone)

    def utterance_stats(self) -> dict:
        """Evidence for the current utterance so far (same fields as on speech_stopped)."""
        lv = self._utt_lv
        return {"voiced_ms": len(lv) * FRAME_MS, "level_db": float(np.percentile(lv, 90)) if lv else None,
                "ref_db": self.primary_level_dbfs, "escaped": self._utt_escaped}

    def _lookback_start(self, start: int) -> int:
        """`start`, or the start of the gated segment that ended less than a second before it."""
        g = self._gated_span
        if g is not None and 0 <= start - g[1] <= LOOKBACK_GAP:
            return g[0]
        return start

    @property
    def pending_start_ms(self) -> int | None:
        """Outside a turn: the earliest audio a coming speech_started may still claim (an onset
        candidate, held or not, and a just-gated segment before it), prefix padding included.
        None when there is none. Whoever buffers audio for the turn must keep it from here."""
        if self.in_speech:
            return None
        if self._cand_start is not None:
            s = self._lookback_start(self._cand_start)
        elif self._gated_span is not None and self.ring.total - self._gated_span[1] <= LOOKBACK_GAP + SR // 2:
            s = self._gated_span[0]
        else:
            return None
        return self._ms(max(0, s - self.prefix_padding_ms * SR // 1000))

    def _cand_level(self) -> float:
        """Level of the onset candidate, comparable with an utterance's 90th-percentile level
        whatever its length: the loudest ~100 ms while it is short, then the second loudest of
        its last 16 voiced frames (a single peak in a long quiet stretch does not qualify it)."""
        lv = self._cand_lv[-16:]
        if len(lv) < 10:
            return self._cand_peak
        return float(np.partition(lv, -2)[-2])

    def _hold_level(self) -> float:
        """Second loudest ~100 ms level of the last ~320 ms (all frames)."""
        h = self._hold
        return float(np.partition(h, -2)[-2]) if len(h) >= 2 else float(h[-1])

    def _count(self, key: str) -> None:
        self.stats[key] += 1
        noise.count(key)

    def _drop_candidate(self, ambient: bool = False) -> None:
        """An onset candidate ended without becoming a turn: note why if a gate was the reason
        (`ambient`: it did not stand out from the noise floor, which is not counted)."""
        ms = self._cand_voiced * FRAME_MS
        if ambient:
            pass
        elif self._cand_held:
            # Remember where it was: if the user turns out to be starting softly (a turn begins
            # within a second), this audio belongs to that turn.
            # (Only this one segment: chaining them would hand a turn seconds of bystander talk.)
            self._gated_span = (max(self._cand_start, self._last_speech_end - LOOKBACK_MAX), self._last_speech_end)
            self._count("gated_barge_ins" if self._cand_assistant else "gated_onsets")
            if log.isEnabledFor(logging.DEBUG):
                log.debug("gated %s: %d ms voiced, peak %.1f dBFS < gate %.1f (user %.1f)",
                          "barge-in" if self._cand_assistant else "onset", ms, self._cand_peak,
                          self.gate_dbfs or 0.0, self.primary_level_dbfs or 0.0)
        elif self._cand_assistant and self._cand_short:
            self._count("short_barge_ins")
            log.debug("barge-in too short: %d ms of speech < %d", ms, self.barge_in_min_ms)
        self._cand_start, self._cand_voiced, self._cand_gap = None, 0, 0
        self._cand_held = self._cand_assistant = self._cand_short = False
        self._cand_peak = -200.0
        self._cand_lv = []

    # ---------------- main entry ----------------
    def feed(self, pcm16k_chunk: np.ndarray) -> list[TurnEvent]:
        x = sanitize(np.asarray(pcm16k_chunk, dtype=np.float32).ravel())
        if not len(x):
            return []
        self.ring.write(x)
        probs = self.vad.feed(x)
        if self._frame_i - self._pruned_at >= 32:      # ~1 s
            self._pruned_at = self._frame_i
            self.echo.prune(self._frame_i)
        if self.mode is None:
            self._frame_i += len(probs)
            return []
        events: list[TurnEvent] = []
        for p in probs:
            i = self._frame_i
            self._frame_i += 1
            fs, fe = i * FRAME, (i + 1) * FRAME
            frame = self.ring.read(fs, fe)
            pw = 0.0
            self._assistant = self.playing
            p_raw = p
            if len(frame):
                f0 = frame - frame.mean()                     # DC offset must not look like energy
                pw = float(np.mean(f0 * f0))
                if self.echo.active(i):
                    self._assistant = True
                    # every frame calibrates the echo model (outside the user's speech)
                    echo = self.echo.is_echo(i, f0, learn=not self.in_speech and self._cand_start is None,
                                             strict=self.in_speech)
                    if echo:
                        p = 0.0                               # assistant echo, not the user
                if pw < self.energy_floor ** 2:
                    p = p_raw = 0.0
            # run of speech-like frames as Silero hears them, echo included (see barge_in_min_ms)
            if p_raw >= self.threshold:
                if self._raw_start is None:
                    self._raw_start = fs
                self._raw_end = fe
                self._raw_gap = 0
            elif self._raw_start is not None and p_raw < self.neg_threshold:
                self._raw_gap += 1
                if self._raw_gap > 3:
                    self._raw_start = None
            self._pow = pw
            self._p3.append(pw)
            self._lvl3 = 10 * np.log10(sum(self._p3) / len(self._p3) + 1e-12)
            self._hold.append(self._lvl3)
            self._pow_s = (self._pow_s * 2 + pw) / 3 if self.in_speech else pw   # ~100 ms smoothing
            if not self.in_speech:
                self._lvl.append(10 * np.log10(pw + 1e-12))
                if len(self._lvl) <= 16 or i % 4 == 0:
                    self._floor_db = float(np.percentile(self._lvl, 20))
            ev = self._step(p, fs, fe)
            if ev is not None:
                events.append(ev)
        return events

    def _step(self, p: float, fs: int, fe: int) -> TurnEvent | None:
        th, nth = self.threshold, self.neg_threshold
        if not self.in_speech:
            min_speech = self.min_speech_ms
            if self.playing:
                th, min_speech = min(0.95, th + 0.15), 2 * min_speech
            if p >= th:
                if self._cand_start is None:
                    self._cand_start = fs
                    self._cand_pow = 0.0
                    self._cand_peak = -200.0
                    self._cand_held = self._cand_assistant = self._cand_short = False
                    self._cand_lv = []
                self._cand_voiced += 1
                self._cand_pow += self._pow
                self._cand_peak = max(self._cand_peak, self._lvl3)
                if len(self._cand_lv) < 4000:
                    self._cand_lv.append(self._lvl3)
                self._cand_gap = 0
                self._last_speech_end = fe
            elif self._cand_start is not None:
                if p < nth:
                    self._cand_gap += 1
                    if self._cand_gap > 3:            # >~100 ms gap: candidate was noise
                        self._drop_candidate()
            span_ok = True
            if self._cand_start is not None:
                self._cand_assistant = self._cand_assistant or self._assistant
                if self._cand_assistant:
                    # Interrupting the assistant takes a little more than a click or a syllable:
                    # the mic must also have held speech-like audio for `barge_in_min_speech_ms`
                    # without a gap. That run is measured before echo gating: over the
                    # assistant's own echo (no client AEC) it is long anyway, and the echo gate,
                    # which already removes some of the user's frames there, stays the only
                    # hurdle; the user is not penalised twice.
                    span_ok = self._raw_start is not None and \
                        self._ms(self._raw_end - self._raw_start) >= self.barge_in_min_ms
                    if not span_ok and self._cand_voiced * FRAME_MS >= min_speech:
                        self._cand_short = True
            if self._cand_start is not None and self._cand_voiced * FRAME_MS >= min_speech and span_ok:
                # onset must stand out from the ambient level (steady babble / TV-like noise
                # is "speech" to Silero but never rises above its own floor)
                lvl = 10 * np.log10(self._cand_pow / self._cand_voiced + 1e-12)
                if len(self._lvl) < 8 or lvl < self._floor_db + self.onset_snr_db:
                    self._drop_candidate(ambient=True)
                    return None
                # ... and reach the level the user speaks at (bystanders are speech too, but quieter)
                gate = self.gate_dbfs
                escaped = False
                if gate is not None and self._cand_level() < gate:
                    # (interrupting the assistant takes twice as long: the cost of a wrong
                    # barge-in is high, and a user who is really there can simply go on talking)
                    need = self.gate_escape_ms * (2 if self._cand_assistant else 1)
                    if not need or self._cand_voiced * FRAME_MS < need:
                        self._cand_held = True        # kept: a soft start may still get loud enough
                        return None
                    escaped = True
                    self._count("escapes")
                    log.debug("quiet speech let through after %d ms (peak %.1f dBFS, gate %.1f)",
                              self._cand_voiced * FRAME_MS, self._cand_peak, gate)
                self._utt_lv = self._cand_lv
                self._cand_lv = []
                self._utt_escaped = escaped
                self._cand_held = False
                self._q_voiced = self._q_gap = 0
                self._q_escaped = False
                self.in_speech = True
                self._voiced = True
                self._speech_start = self._cand_start
                pad = self.prefix_padding_ms * SR // 1000
                self._utt_start = max(0, self.ring.oldest, self._lookback_start(self._cand_start) - pad)
                self._gated_span = None
                self._resume = 0
                self._paused_fired = False
                self._p_complete = None
                self._next_eval = None
                self._required_ms = None
                return TurnEvent("speech_started", self._ms(self._utt_start), self._ms(fe))
            return None

        # ---- in speech ----
        if p >= nth and len(self._lvl) >= 8 and \
                10 * np.log10(self._pow_s + 1e-12) < self._floor_db + self.onset_snr_db - 4:
            p = 0.0          # no louder than the ambient floor (babble / TV): not the user's speech
        p = self._gate_in_turn(p, th, nth)
        silence_ms = self._ms(fe - self._last_speech_end)
        if p >= th and len(self._utt_lv) < 4000:
            self._utt_lv.append(self._lvl3)
        if p >= th:
            if silence_ms > 3 * FRAME_MS:
                self._resume += 1                     # resuming after a real pause: confirm
                if self._resume >= 2:
                    self._resume_speech(fe)
            else:
                self._resume_speech(fe)
            return None
        if p >= nth and self._voiced and silence_ms <= FRAME_MS:
            self._last_speech_end = fe                 # hysteresis: still inside the word
            return None
        self._voiced = False
        if p < nth:
            self._resume = 0
        silence_ms = self._ms(fe - self._last_speech_end)

        if silence_ms >= self.pause_ms and not self._paused_fired:
            self._paused_fired = True
            if self.on_pause is not None:
                try:
                    self.on_pause(self._utterance(self._last_speech_end),
                                  self._ms(self._utt_start), self._ms(self._last_speech_end))
                except Exception:  # never let a callback break turn detection
                    log.exception("on_pause callback failed")

        # Speech-like audio that is still below the gate is arriving right now: it may be the
        # user's next phrase starting softly. Give it ~320 ms to reach their level before the
        # turn is ended under it (a bystander delays the decision by that much, no more).
        if self._q_voiced and not self._q_gap and not self._q_escaped and self._q_voiced <= HOLD_FRAMES:
            return None

        if self.mode == "server_vad":
            if silence_ms >= self.silence_duration_ms:
                return self._stop(fe, None)
            return None

        # semantic_vad
        if silence_ms >= self.pause_ms and (self._next_eval is None or silence_ms >= self._next_eval):
            audio = self.ring.read(max(self._utt_start, fe - 8 * SR), fe)   # model sees <= 8 s
            self._p_complete = self._smart.predict(audio)
            if self._hint_incomplete:
                self._p_complete = min(self._p_complete, 0.3)
            elif self._hint_complete:
                self._p_complete = max(self._p_complete, 0.8)
            self._required_ms = self._required_silence(self._p_complete)
            self._next_eval = silence_ms + 400
        mx = EAGERNESS[self.eagerness][2]
        if (self._required_ms is not None and silence_ms >= self._required_ms) or silence_ms >= mx:
            return self._stop(fe, self._p_complete)
        return None

    def _turn_gate(self) -> float | None:
        """The gate inside a turn. Once the turn holds enough speech, its own level is the
        reference: it is the same person at the same distance right now (and it is all there is
        in the first turn of a session). Before that, the session's reference."""
        if not self.gate_on or self.gate_margin_db <= 0:
            return None
        n = len(self._utt_lv)
        if n * FRAME_MS >= LEVEL_MIN_VOICED_MS:
            if self._own_db is None or n - self._own_n >= 8:
                self._own_db, self._own_n = float(np.percentile(self._utt_lv, 90)), n
            return min(self._own_db - self.gate_margin_db, self.gate_ceiling_db)
        return self.gate_dbfs

    def _gate_in_turn(self, p: float, th: float, nth: float) -> float:
        """Primary-speaker gate inside a turn: speech-like frames count while there was gate-level
        energy within the last ~320 ms (the user's own soft syllables and word ends pass), or once
        a quieter run lasted twice `primary_escape_ms`. Anything else (a bystander talking on after the
        user finished) is returned as 0: it neither extends the turn nor resets its timers."""
        gate = self._turn_gate()
        if gate is None:
            return p
        if p >= nth and self._hold_level() >= gate:
            self._q_voiced = self._q_gap = 0          # the user (or a soft start of theirs): not a quiet run
            self._q_escaped = False
            return p
        if p >= th:
            self._q_voiced += 1
            self._q_gap = 0
            if self._q_escaped:
                return p
            if self.gate_escape_ms and self._q_voiced * FRAME_MS >= 2 * self.gate_escape_ms:
                self._q_escaped = True
                self._count("escapes")
                log.debug("quiet speech inside the turn let through after %d ms", self._q_voiced * FRAME_MS)
                return p
            return 0.0
        if p >= nth:
            return p if self._q_escaped else 0.0
        if self._q_voiced:
            self._q_gap += 1
            if self._q_gap > 3:                       # the quiet run is over
                if not self._q_escaped and self._q_voiced * FRAME_MS >= self.min_speech_ms:
                    self._count("gated_extensions")
                    log.debug("gated inside the turn: %d ms of speech below %.1f dBFS",
                              self._q_voiced * FRAME_MS, gate)
                self._q_voiced = self._q_gap = 0
                self._q_escaped = False
        return p

    def _resume_speech(self, fe: int):
        self._voiced = True
        self._resume = 0
        self._last_speech_end = fe
        self._paused_fired = False
        self._p_complete = None
        self._next_eval = None
        self._required_ms = None
        self._hint_incomplete = self._hint_complete = False

    def _stop(self, fe: int, p_complete: float | None) -> TurnEvent:
        end = self._last_speech_end
        audio = self._utterance(end)
        self.last_utterance = audio
        st = self.utterance_stats()
        seq = 0
        if st["level_db"] is not None and st["voiced_ms"] >= LEVEL_MIN_VOICED_MS:
            seq = self._record_level(st["level_db"], st["escaped"])
        if self._q_voiced and not self._q_escaped and self._q_voiced * FRAME_MS >= self.min_speech_ms:
            self._count("gated_extensions")           # a quiet run was still going when the turn ended
        self._count("turns")
        ev = TurnEvent("speech_stopped", self._ms(end), self._ms(fe), p_complete, audio,
                       voiced_ms=st["voiced_ms"], level_db=st["level_db"], ref_db=st["ref_db"],
                       escaped=st["escaped"], seq=seq)
        self._idle()
        return ev

    def force_stop(self) -> TurnEvent | None:
        """End the current turn now (e.g. client commit / end of stream)."""
        if not self.in_speech:
            return None
        return self._stop(self.ring.total, self._p_complete)
