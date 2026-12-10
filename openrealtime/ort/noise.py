"""Telling noise from the participant: text-side checks and the counters behind `/health`.

Two things go wrong when a session runs in a room with other people talking:

* Whisper invents text for audio that holds no (intelligible) speech: its stock phrases
  ("Thank you.", "Thanks for watching!", subtitle credits) or the transcription *prompt* itself
  ("Transcribe only in English").
* Quiet speech of bystanders is detected as the user speaking (see `ort.turn`, primary-speaker gate).

This module holds what needs no model: the phrase lists, the prompt-leak test and `classify`, which
decides from the text plus the acoustic evidence of the utterance (how much voiced audio, how loud
compared with the user's earlier speech) whether a transcript is noise. `ort.stt` applies the text
rules next to the decoder's own confidences; `ort.session` applies `classify` with the turn
detector's evidence to whatever the engine's STT returned. A suppressed transcript is the empty
string, which is what clients already treat as "nothing was said".

Process-wide counters (`count`, `snapshot`) are shown under "noise" in `GET /health`.
"""
from __future__ import annotations

import re
import threading
from dataclasses import dataclass

# ------------------------------------------------------------------ counters

_lock = threading.Lock()
_COUNTS: dict[str, int] = {
    # transcripts replaced by '' (ort.session; any engine)
    "transcripts_suppressed": 0,          # total of the three below
    "suppressed_prompt_leak": 0,          # the transcript was (part of) the transcription prompt
    "suppressed_stock_phrase": 0,         # "Thanks for watching", subtitle credits: never said to an assistant
    "suppressed_weak_audio": 0,           # "Thank you." / "Bye." with too little, too quiet or too much audio behind it
    # turn detector (ort.turn)
    "gated_onsets": 0,                    # speech-like segments below the primary speaker's level: no turn started
    "gated_barge_ins": 0,                 # ... while the assistant was speaking: it was not cut off
    "gated_extensions": 0,                # ... inside an open turn: the end-of-turn timer kept running
    "short_barge_ins": 0,                 # too short to interrupt the assistant (ORT_BARGE_IN_MIN_SPEECH_MS)
    "escapes": 0,                         # quiet but sustained speech let through (ORT_PRIMARY_ESCAPE_MS)
    "turns": 0,                           # speech_stopped events, for scale
    # final transcripts the Whisper engine itself returned as '' (ort.stt), by reason; further
    # reasons ("stt_silence", "stt_empty", ...) appear once they occur
    "stt_prompt_leak": 0,
    "stt_hallucination_phrase": 0,
    "stt_no_voiced_audio": 0,
}


def count(key: str, n: int = 1) -> None:
    with _lock:
        _COUNTS[key] = _COUNTS.get(key, 0) + n


def snapshot() -> dict[str, int]:
    with _lock:
        return dict(_COUNTS)


def reset_counters() -> None:
    with _lock:
        for k in _COUNTS:
            _COUNTS[k] = 0


# ------------------------------------------------------------------ text

def norm(s: str | None) -> str:
    """Lowercase, punctuation → space, whitespace collapsed ("Thank you!" → "thank you")."""
    s = re.sub(r"[^\w\s']|_", " ", (s or "").lower())
    return re.sub(r"\s+", " ", s).strip()


# Never said to a voice assistant, whatever the audio: Whisper's training-data credits.
ALWAYS = {norm(p) for p in """
thanks for watching | thank you for watching | thanks for watching and see you next time
thank you for watching and see you next time | please subscribe | like and subscribe
please like and subscribe | don't forget to subscribe | see you in the next video
subtitles by the amara.org community | amara.org | transcribed by
vielen dank fürs zuschauen | danke fürs zuschauen | vielen dank für's zuschauen
untertitel im auftrag des zdf | untertitel der amara.org-community | untertitel von stephanie geiges
untertitelung des zdf | untertitelung im auftrag des zdf | copyright wdr
gracias por ver el video | gracias por ver | subtítulos realizados por la comunidad de amara.org
subtítulos por la comunidad de amara.org | suscríbete al canal | suscríbete
merci d'avoir regardé cette vidéo | merci d'avoir regardé | merci d'avoir regardé la vidéo
sous-titres réalisés par la communauté d'amara.org | sous-titrage société radio-canada
sous-titres réalisés para la communauté d'amara.org | abonnez-vous
продолжение следует | субтитры сделал dimatorzok | редактор субтитров
""".replace("\n", "|").split("|") if p.strip()}

# ... and anything starting like a subtitle credit.
ALWAYS_PREFIX = tuple(norm(p) for p in (
    "subtitles by", "subtitled by", "subtitles made by", "captions by", "captioned by", "transcribed by",
    "transcription by", "translated by", "untertitel im auftrag", "untertitel der", "untertitel von",
    "untertitelung", "sous-titres réalisés", "sous-titrage", "sous-titres par", "subtítulos realizados",
    "subtítulos por", "subtitulado por", "субтитры",
))

# Whisper's answers to silence / murmur that are also things people really say: suppressed only
# when the audio behind them is weak (see `classify`).
CLASSIC = {norm(p) for p in """
thank you | thank you. thank you | thank you very much | thank you so much | thanks | thank you thank you
you | you you | bye | bye bye | bye-bye | goodbye | see you | see you next time | see you later
thanks for listening | thank you for listening
vielen dank | danke | danke schön | dankeschön | danke sehr | tschüss | tschüs | auf wiedersehen | bis bald
bis zum nächsten mal
gracias | muchas gracias | adiós | hasta luego | hasta la próxima
merci | merci beaucoup | au revoir | à bientôt | à la prochaine
спасибо | пока
""".replace("\n", "|").split("|") if p.strip()}


def stock_phrase(text: str) -> str | None:
    """'always' (a credit line), 'classic' (a silence hallucination that is also a real phrase) or None."""
    n = norm(text)
    if not n:
        return None
    if n in ALWAYS or n.startswith(ALWAYS_PREFIX):
        return "always"
    if n in CLASSIC:
        return "classic"
    return None


def _lcs(a: list[str], b: list[str]) -> int:
    """Length of the longest common (ordered, not necessarily contiguous) subsequence."""
    prev = [0] * (len(b) + 1)
    for x in a:
        cur = [0]
        for j, y in enumerate(b):
            cur.append(prev[j] + 1 if x == y else max(prev[j + 1], cur[j]))
        prev = cur
    return prev[-1]


def _longest_run(a: list[str], b: list[str]) -> int:
    """Length of the longest contiguous word run that a and b share."""
    best = 0
    prev = [0] * (len(b) + 1)
    for x in a:
        cur = [0]
        for j, y in enumerate(b):
            cur.append(prev[j] + 1 if x == y else 0)
            best = max(best, cur[-1])
        prev = cur
    return best


def _clause_starts(prompt: str) -> set[int]:
    """Word indices (in the normalised prompt) where a sentence or clause begins."""
    out, n = set(), 0
    for part in re.split(r"[.;:!?\n]+", prompt or ""):
        w = norm(part).split()
        if w:
            out.add(n)
            n += len(w)
    return out


def is_prompt_leak(text: str | None, prompt: str | None) -> bool:
    """Is `text` the transcription prompt coming back as a transcript?

    Whisper conditions on the prompt as "previous text" and, given audio without clear speech,
    sometimes continues or repeats it. True when the transcript (two words or more) is

    * a contiguous part of the prompt of four words or more ("leave background noise
      untranscribed"), or a shorter one from the beginning of one of its sentences / clauses
      ("Transcribe only"),
    * a near-copy of four words or more: >= 75 % of its words appear in the prompt in the same
      order, including at least two adjacent ones ("Transcribe only in English" for
      "... Transcribe only clearly spoken English words ..."), or
    * mostly one long quote of it (a run of >= 4 words covering >= 60 % of the transcript).
    * short (<= 8 words) and opening with the first two words of one of its sentences.

    One-word transcripts are never a leak ("English." is an answer), nor are two or three words
    from the middle of the prompt ("in English", "using a website") or ordinary sentences that
    merely share vocabulary with it."""
    t, p = norm(text).split(), norm(prompt).split()
    if len(t) < 2 or len(p) < 2:
        return False
    run = _longest_run(t, p)
    if run == len(t):
        if run >= 4:
            return True
        starts = _clause_starts(prompt or "")
        return any(p[i:i + run] == t for i in starts)
    if run >= 4 and run >= 0.6 * len(t):
        return True
    # a short transcript that opens like one of the prompt's sentences and then drifts
    # ("Transcribe only in English as a teacher.", seen from Whisper on white noise)
    if len(t) <= 8 and any(p[i:i + 2] == t[:2] for i in _clause_starts(prompt or "")):
        return True
    if len(t) >= 4 and run >= 2 and _lcs(t, p) >= 0.75 * len(t):
        return True
    return False


# ------------------------------------------------------------------ evidence

@dataclass
class Evidence:
    """What the turn detector measured for one utterance (all optional: None = unknown)."""
    voiced_ms: int | None = None        # audio the VAD counted as the user's speech
    level_db: float | None = None       # level of that speech (dBFS, 90th percentile of ~100 ms frames)
    ref_db: float | None = None         # the user's usual level in this session before this utterance
    escaped: bool = False               # below the primary-speaker gate, let through for being sustained

    @property
    def rel_db(self) -> float | None:
        if self.level_db is None or self.ref_db is None:
            return None
        return self.level_db - self.ref_db


def classify(text: str | None, prompt: str | None = None, ev: Evidence | None = None, *,
             min_voiced_ms: int = 300, margin_db: float = 10.0, max_ms_per_word: int = 700,
             max_ms_base: int = 1500) -> str | None:
    """Reason to suppress a final transcript, or None to keep it.

    'prompt_leak'   the transcript is the transcription prompt (any audio).
    'stock_phrase'  a credit line Whisper learned from subtitles (any audio).
    'weak_audio'    one of Whisper's silence phrases ("Thank you.", "Bye.", "Danke.") *and* weak
                    acoustic evidence that the user said it: less than `min_voiced_ms` of voiced
                    audio; or speech more than `margin_db` below the user's usual level (a
                    bystander, murmur); or far more speech than the phrase can account for
                    (`max_ms_base` + `max_ms_per_word` per word: Whisper summarised babble it
                    could not make out). Without evidence (manual commits, other detectors)
                    these phrases are kept: a clearly spoken "Thank you." always comes through."""
    if not norm(text):
        return None
    if prompt and is_prompt_leak(text, prompt):
        return "prompt_leak"
    kind = stock_phrase(text)
    if kind == "always":
        return "stock_phrase"
    if kind == "classic" and ev is not None:
        v = ev.voiced_ms
        if v is not None and min_voiced_ms > 0 and v < min_voiced_ms:
            return "weak_audio"
        rel = ev.rel_db
        if rel is not None and margin_db > 0 and rel < -margin_db:
            return "weak_audio"
        if v is not None and max_ms_per_word > 0 and v > max_ms_base + max_ms_per_word * len(norm(text).split()):
            return "weak_audio"
    return None
