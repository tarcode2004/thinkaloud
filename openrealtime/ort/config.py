"""Server configuration (environment variables).

ORT_HOST / ORT_PORT            bind address (default 0.0.0.0:8787)
ORT_API_KEY                    optional; when set, minting tokens / opening sessions with a raw key
                               requires `Authorization: Bearer $ORT_API_KEY` (ek_ tokens always work)
OPENREALTIME_LLM               'openrouter' (default) | 'openai' (Responses API, OPENAI_API_KEY,
                               ORT_LLM_MODEL default gpt-6.1-terra, falls back to OpenRouter) | 'mock'
ORT_DEFAULT_MODEL              model echoed when the client names none (default gpt-realtime)
ORT_MODEL_ALIASES              optional 'gpt-realtime=deepseek/deepseek-v4-flash,foo=bar' or JSON;
                               any requested model maps to the configured LLM (alias → ORT_LLM_MODEL override)
ORT_TOKEN_TTL_S                ephemeral key lifetime (default 600, max 7200)
ORT_STUN                       optional comma list of STUN/TURN urls for WebRTC (default: host candidates only)
ORT_CORS_ORIGINS               '*' (default) or comma list
ORT_STATIC_DIR                 playground directory (default ort/static)
ORT_TRANSCRIPT_PACING          'audio' (default: captions follow playback) | 'eager' (OpenAI-like, as generated)
ORT_WS_AUDIO_LEAD_MS           WebSocket: how far ahead of real time audio is sent (default 600)
ORT_WEBRTC_PLAYOUT_DELAY_MS    estimated network+jitter-buffer delay subtracted from "played" (default 60)
ORT_ECHO_GATE                  1 (default): tell the turn detector what is playing so echo of the assistant's
                               own voice in the mic does not barge in (matters for WS clients without AEC)
ORT_QUESTION_RISE_ST           English yes/no questions end rising by this many semitones (default 5; 0 = off,
                               Kokoro's own contour falls even on '?')
ORT_SPECULATIVE                1 (default): start STT/LLM on a likely end of turn, discard if the user resumes
ORT_PARTIAL_TRANSCRIPTS        1 (default): live input transcription deltas while the user talks
ORT_LEGACY_ITEM_CREATED        0 (default): also emit beta `conversation.item.created`
ORT_DEVICE                     cuda (default) | cpu for STT/TTS
ORT_MAX_SESSIONS               concurrent session cap (default 16)
ORT_CONTEXT_TOKENS             LLM context window used for `truncation` (default 32768, like gpt-realtime)
ORT_MAX_INPUT_BUFFER_S         input audio kept uncommitted at most (default 600 s; oldest dropped)
ORT_WS_HEARTBEAT_S             WebSocket ping interval; a client that misses a pong is dropped (default 30)
ORT_WEBRTC_CONNECT_TIMEOUT_S   a WebRTC call that is not connected this long after the answer is closed (default 20)
ORT_TTS_AHEAD_S                synthesize at most this much audio ahead of playback per response (default 2.0)
ORT_MAX_EVENT_BYTES            largest accepted client event (default 16 MiB; bigger ones get an error event)

Background noise and bystanders (see ort/noise.py and the "Bystanders" part of ort/turn.py; counters under
"noise" in GET /health):
ORT_NOISE_FILTER               1 (default): a transcript that is the transcription prompt coming back, a subtitle
                               credit ("Thanks for watching") or a Whisper silence phrase ("Thank you.", "Bye.")
                               with weak audio behind it is replaced by '' (input_audio_transcription.completed
                               then carries transcript '' and `noise: {reason}`). 0: transcripts pass as they are
ORT_HALLUCINATION_MIN_VOICED_MS  a silence phrase needs this much voiced audio to be believed (default 300)
ORT_PRIMARY_GATE               1 (default): speech-like audio only starts / extends a turn or interrupts the
                               assistant when it comes within ORT_PRIMARY_MARGIN_DB of the level the user has
                               spoken at in this session. 0: every voice counts (the behaviour before the gate)
ORT_PRIMARY_MARGIN_DB          how far below the user's usual level speech may be (default 10). Raise it (12-15)
                               if a quiet participant is being ignored; lower it (7-8) if bystanders still get in
ORT_PRIMARY_ESCAPE_MS          quieter speech starts a turn anyway once it went on this long without a 100 ms gap
                               (default 2000; twice as long to extend a turn or interrupt the assistant; 0: never).
                               Lower it if participants who lean far back are not heard; raise it if long
                               stretches of background conversation get in
ORT_PRIMARY_CEILING_DBFS       the gate is never above this level (default -24): speech louder than this always counts
ORT_BARGE_IN_MIN_SPEECH_MS     speech must span this long to interrupt the assistant while it is audible (default
                               250; the voiced audio needed stays turn_detection.min_speech_ms, 160)

Limits for tokens that reach untrusted clients (0 switches a limit off):
ORT_MAX_SESSIONS_PER_TOKEN     concurrent sessions per ephemeral key, or per `X-ORT-Owner` given when the key was
                               minted (default 2). One more evicts that key's oldest session (`session_replaced`).
ORT_MAX_SESSIONS_PER_IP        concurrent sessions per client address (default 8; IPv6 per /64). The address is
                               the peer, or the last X-Forwarded-For entry when the peer is loopback / private
                               (a tunnel or reverse proxy on this machine). Unknown addresses are not limited.
ORT_MAX_SESSION_S              session lifetime (default 10800 = 3 h); then `session_expired` and close
ORT_SESSION_IDLE_TIMEOUT_S     close a session after this long without any client event, client audio frame or
                               assistant output (default 900; a streaming microphone is activity, even when silent)
ORT_REAP_INTERVAL_S            how often lifetime / idle are checked (default 5)
ORT_SESSION_MAX_LLM_REQUESTS   LLM requests per session, speculative / hedged / re-asked ones included (default 6000)
ORT_SESSION_MAX_OUTPUT_TOKENS  LLM output tokens per session (default 500000)
ORT_MAX_INSTRUCTIONS_CHARS     longest `instructions` in a session or response (default 100000)
ORT_MAX_TOOLS / ORT_MAX_TOOLS_CHARS   tools per session or response (default 64) and their total JSON size (default 100000)
ORT_MAX_TOKENS                 unexpired ephemeral keys kept at once (default 1000; further mints get 429)
ORT_MAX_HTTP_BODY_BYTES        largest HTTP request body (default 1 MiB)
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path


def _bool(name: str, default: bool) -> bool:
    v = os.environ.get(name)
    if v is None or v == "":
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, "") or default)
    except ValueError:
        return default


def _float(name: str, default: float) -> float:
    try:
        v = float(os.environ.get(name, "") or default)
    except ValueError:
        return default
    return v if v == v and abs(v) != float("inf") else default


def _aliases(raw: str | None) -> dict[str, str]:
    if not raw:
        return {}
    raw = raw.strip()
    if raw.startswith("{"):
        try:
            return {str(k): str(v) for k, v in json.loads(raw).items()}
        except (ValueError, AttributeError):
            return {}
    out = {}
    for part in raw.split(","):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.strip()] = v.strip()
    return out


@dataclass
class Config:
    host: str = "0.0.0.0"
    port: int = 8787
    api_key: str | None = None
    llm: str = "openrouter"
    default_model: str = "gpt-realtime"
    model_aliases: dict[str, str] = field(default_factory=dict)
    token_ttl_s: int = 600
    stun: list[str] = field(default_factory=list)
    cors_origins: list[str] = field(default_factory=lambda: ["*"])
    static_dir: str = str(Path(__file__).parent / "static")
    transcript_pacing: str = "audio"
    ws_audio_lead_ms: int = 600
    webrtc_playout_delay_ms: int = 60
    speculative: bool = True
    echo_gate: bool = True
    question_rise_st: float = 5.0
    partial_transcripts: bool = True
    legacy_item_created: bool = False
    device: str = "cuda"
    max_sessions: int = 16
    max_event_bytes: int = 16 * 1024 * 1024
    context_tokens: int = 32768
    tts_ahead_s: float = 2.0
    ws_heartbeat_s: float = 30.0
    webrtc_connect_timeout_s: float = 20.0
    max_input_buffer_s: int = 600
    max_sessions_per_token: int = 2
    max_sessions_per_ip: int = 8
    max_session_s: float = 10800.0
    session_idle_timeout_s: float = 900.0
    reap_interval_s: float = 5.0
    session_max_llm_requests: int = 6000
    session_max_output_tokens: int = 500_000
    max_tokens: int = 1000
    max_http_body_bytes: int = 1024 * 1024
    noise_filter: bool = True
    hallucination_min_voiced_ms: int = 300
    primary_gate: bool = True
    primary_margin_db: float = 10.0
    primary_escape_ms: int = 2000
    primary_ceiling_dbfs: float = -24.0
    barge_in_min_speech_ms: int = 250

    def turn_defaults(self) -> dict:
        """Server-side defaults for ort.turn.TurnDetector (a session's turn_detection may override them)."""
        return {"primary_gate": self.primary_gate, "primary_margin_db": self.primary_margin_db,
                "primary_escape_ms": self.primary_escape_ms, "primary_ceiling_dbfs": self.primary_ceiling_dbfs,
                "barge_in_min_speech_ms": self.barge_in_min_speech_ms}

    @classmethod
    def from_env(cls) -> "Config":
        e = os.environ.get
        return cls(
            host=e("ORT_HOST", "0.0.0.0"),
            port=_int("ORT_PORT", 8787),
            api_key=e("ORT_API_KEY") or None,
            llm=(e("OPENREALTIME_LLM") or "openrouter").lower(),
            default_model=e("ORT_DEFAULT_MODEL", "gpt-realtime"),
            model_aliases=_aliases(e("ORT_MODEL_ALIASES")),
            token_ttl_s=max(10, min(7200, _int("ORT_TOKEN_TTL_S", 600))),
            stun=[u.strip() for u in (e("ORT_STUN") or "").split(",") if u.strip()],
            cors_origins=[o.strip() for o in (e("ORT_CORS_ORIGINS") or "*").split(",") if o.strip()],
            static_dir=e("ORT_STATIC_DIR") or str(Path(__file__).parent / "static"),
            transcript_pacing=(e("ORT_TRANSCRIPT_PACING") or "audio").lower(),
            ws_audio_lead_ms=max(0, _int("ORT_WS_AUDIO_LEAD_MS", 600)),
            webrtc_playout_delay_ms=max(0, _int("ORT_WEBRTC_PLAYOUT_DELAY_MS", 60)),
            speculative=_bool("ORT_SPECULATIVE", True),
            echo_gate=_bool("ORT_ECHO_GATE", True),
            question_rise_st=max(0.0, min(12.0, float(e("ORT_QUESTION_RISE_ST") or 5))),
            partial_transcripts=_bool("ORT_PARTIAL_TRANSCRIPTS", True),
            legacy_item_created=_bool("ORT_LEGACY_ITEM_CREATED", False),
            device=e("ORT_DEVICE", "cuda"),
            max_sessions=max(1, _int("ORT_MAX_SESSIONS", 16)),
            max_event_bytes=max(64 * 1024, _int("ORT_MAX_EVENT_BYTES", 16 * 1024 * 1024)),
            context_tokens=max(1024, _int("ORT_CONTEXT_TOKENS", 32768)),
            tts_ahead_s=float(e("ORT_TTS_AHEAD_S") or 2.0),
            ws_heartbeat_s=max(1.0, float(_int("ORT_WS_HEARTBEAT_S", 30))),
            webrtc_connect_timeout_s=max(1.0, float(_int("ORT_WEBRTC_CONNECT_TIMEOUT_S", 20))),
            max_input_buffer_s=max(30, _int("ORT_MAX_INPUT_BUFFER_S", 600)),
            max_sessions_per_token=max(0, _int("ORT_MAX_SESSIONS_PER_TOKEN", 2)),
            max_sessions_per_ip=max(0, _int("ORT_MAX_SESSIONS_PER_IP", 8)),
            max_session_s=max(0.0, float(_int("ORT_MAX_SESSION_S", 10800))),
            session_idle_timeout_s=max(0.0, float(_int("ORT_SESSION_IDLE_TIMEOUT_S", 900))),
            reap_interval_s=max(1.0, float(_int("ORT_REAP_INTERVAL_S", 5))),
            session_max_llm_requests=max(0, _int("ORT_SESSION_MAX_LLM_REQUESTS", 6000)),
            session_max_output_tokens=max(0, _int("ORT_SESSION_MAX_OUTPUT_TOKENS", 500_000)),
            max_tokens=max(1, _int("ORT_MAX_TOKENS", 1000)),
            max_http_body_bytes=max(16 * 1024, _int("ORT_MAX_HTTP_BODY_BYTES", 1024 * 1024)),
            noise_filter=_bool("ORT_NOISE_FILTER", True),
            hallucination_min_voiced_ms=max(0, _int("ORT_HALLUCINATION_MIN_VOICED_MS", 300)),
            primary_gate=_bool("ORT_PRIMARY_GATE", True),
            primary_margin_db=max(0.0, min(40.0, _float("ORT_PRIMARY_MARGIN_DB", 10.0))),
            primary_escape_ms=max(0, _int("ORT_PRIMARY_ESCAPE_MS", 2000)),
            primary_ceiling_dbfs=max(-80.0, min(0.0, _float("ORT_PRIMARY_CEILING_DBFS", -24.0))),
            barge_in_min_speech_ms=max(0, min(5000, _int("ORT_BARGE_IN_MIN_SPEECH_MS", 250))),
        )

    def resolve_model(self, requested: str | None) -> tuple[str, str | None]:
        """(model name echoed to the client, LLM model override or None). Any model string is accepted."""
        name = (requested or "").strip() or self.default_model
        return name, self.model_aliases.get(name)
