# OpenRealtime

A self-hosted voice agent server that speaks the **OpenAI Realtime API** wire protocol: the same ephemeral tokens, WebRTC SDP exchange, `oai-events` data channel and WebSocket events. Clients built for `gpt-realtime` can switch by changing one base URL, and the conversation never touches OpenAI.

The server runs this pipeline:

```
mic ─WebRTC/WS─▶ Silero VAD ─▶ turn detector ──────────────────────────┐
                    │          (silence, or semantic: smart-turn v3)    │
                    └▶ Whisper large-v3-turbo (CUDA graphs, partials)   │
                                                                        ▼
speaker ◀─WebRTC/WS─ Kokoro-82M (clause streaming) ◀─ DeepSeek V4 Flash via OpenRouter
                                                      (provider hedging, tool-call harness)
```

Speech recognition and synthesis run locally on the GPU. Only the text of the conversation leaves the machine, and it goes to OpenRouter.

## Measured on an NVIDIA GB10 (DGX Spark)

| Stage | p50 |
|---|---|
| **Voice to voice, end of speech → first audio, DeepSeek V4 Flash, semantic VAD** | **835 ms** (best 712 ms, p95 1.9 s) |
| Voice to voice with an LLM that answers in 250 ms (protocol and engine overhead) | 600 ms |
| Whisper turbo final transcript, 1 s / 6 s / 10 s of audio | 98 / 142 / 171 ms |
| Kokoro time to first audio | 25–50 ms |
| smart-turn v3 end-of-turn inference | 13 ms |
| Silero VAD per 32 ms frame | 0.06 ms |
| Barge-in: speech onset → audio stopped (WS client flush / WebRTC received audio) | 81 ms / 250 ms |
| Barge-in: truncated assistant text vs what was actually heard (Whisper on the played audio) | ±1 word: WS 10/10, WebRTC 9/10 |
| Voice to voice with 1 / 2 / 4 / 8 concurrent sessions (mock LLM, 250 ms TTFT), p50 | 679 / 750 / 1117 / 1082 ms |

The biggest remaining cost is the LLM's time to first token. That depends far more on the OpenRouter provider than on the model: today Parasail answered in about 0.45 s and the default route in 6 s. The provider scoreboard and hedging below are there to absorb that variance.

## What makes it good

**Turn-taking**
- *Semantic end of turn.* After a short pause, smart-turn v3 decides whether the sentence is finished. A complete sentence ends the turn in about 380 ms. "I want to, um" keeps the floor for seconds instead of getting interrupted.
- *Speculative start.* At the first likely pause the server starts transcribing and calls the LLM. If the user keeps talking, both are thrown away. This saves about 250 ms per turn.
- *Barge-in that matches what was heard.* The outgoing audio clock is tracked precisely. When the user interrupts, the queue is flushed, and the assistant's item is truncated to the words actually played.

**Speech recognition**
- *Hallucination guard.* An energy gate, a blacklist of known Whisper filler phrases and a VAD cross-check stop silence and noise from turning into "Thank you." The same words still get through when someone actually says them.

**Speech output**
- *Captions follow the voice.* Transcript deltas are paced to audio playback, not to generation. You can switch back to OpenAI's eager behaviour with `ORT_TRANSCRIPT_PACING=eager`.
- *Speech normalisation.* Markdown, emoji and URLs are never read aloud, and numbers, currency, times and ordinals are spoken as words.

**DeepSeek over OpenRouter**
- *Provider hedging.* A live scoreboard tracks time to first token per provider, with cooldowns after 429 and 5xx errors. If the best provider hasn't sent a token by its own p90, a second request goes out, and the slower stream is cancelled.
- *Tool-calling harness.*
  - Every tool call is checked against its schema.
  - Broken arguments are repaired first; if that fails, the model is re-asked once, and as a last resort valid arguments are built from the schema.
  - Tool calls the model writes as plain text (DeepSeek DSML tokens, `<tool_call>`, JSON blocks, `fn(...)`) are recovered and kept out of the spoken stream.
  - `tool_choice` `auto`, `none`, `required` and named tools are all supported. Preambles before a tool call can optionally be suppressed.

## Run it

```bash
cd openrealtime
python3 -m venv .venv
.venv/bin/pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu130   # match your GPU
.venv/bin/pip install -r requirements.txt
hf download pipecat-ai/smart-turn-v3 --local-dir models/smart-turn-v3
export OPENROUTER_API_KEY=...            # or keep it in ~/.hermes/.env
.venv/bin/python -m ort                  # http://localhost:8787 (the playground is at /)
```

Whisper and Kokoro download from Hugging Face on first start. Warmup takes about 15 s while the Whisper CUDA graphs are captured. To run without any LLM key, use `OPENREALTIME_LLM=mock`.

**Use it from an OpenAI Realtime client.** Point the base URL at `http://localhost:8787/v1`. The server provides:
- `POST /v1/realtime/client_secrets`
- `POST /v1/realtime/calls` (WebRTC)
- `GET /v1/realtime` (WebSocket)

**Use it from ThinkAloud.** Set these in the repo's `.env`:

```bash
REALTIME_BASE_URL=http://localhost:8787/v1
REALTIME_PUBLIC_URL=https://<tunnel-to-8787>/v1   # what participants' browsers can reach
```

The settings are listed at the top of [`ort/config.py`](ort/config.py). The ones you'll most likely change:
- `ORT_LLM_MODEL`
- `ORT_LLM_PROVIDERS`
- `ORT_HEDGE`
- `ORT_SPECULATIVE`
- `ORT_TRANSCRIPT_PACING`
- `ORT_API_KEY`
- `ORT_STUN`

## Tests and benchmarks

```bash
.venv/bin/python -m pytest tests -q          # offline tests (engine, LLM harness, protocol, WebRTC loopback)
CUDA_VISIBLE_DEVICES= .venv/bin/python -m pytest tests -q   # same without touching the GPU (engine tests skip)
.venv/bin/python bench/engine_bench.py       # VAD / smart-turn / STT / TTS latencies
.venv/bin/python bench/v2v_bench.py --vad semantic_vad            # voice to voice, mock LLM
.venv/bin/python bench/v2v_bench.py --vad semantic_vad --llm openrouter --runs 10   # real DeepSeek (costs a few cents)
ORT_LIVE_LLM=1 .venv/bin/python bench/llm_bench.py                # per-provider TTFT and tool-call precision
.venv/bin/python bench/load_bench.py --n 1,2,4,8                  # concurrent sessions: v2v p50/p95 per N
.venv/bin/python bench/v2v_bench.py --bargein ws,webrtc --runs 10 # barge-in latency and truncation accuracy
```

The tests never call OpenAI or OpenRouter. Live LLM checks only run when you opt in.

## Background noise and bystanders

In a room where other people talk, two things used to go wrong: Whisper "transcribed" murmur as `Thank you.` or as the transcription prompt itself (`Transcribe only in English`), and quiet speech from across the room counted as the user talking, which cut the assistant off and kept the user's turn open long after they had finished. Both are handled on the server; clients need no change.

- **Noise transcripts become empty.** A transcript that is the transcription prompt coming back, a subtitle credit (`Thanks for watching`, `Untertitel im Auftrag des ZDF`), or a courtesy phrase (`Thank you.`, `Bye.`, `Danke.`, `Gracias.`, `Merci.`) with weak audio behind it is replaced by the empty string. "Weak" means less than `ORT_HALLUCINATION_MIN_VOICED_MS` of voiced audio (default 300), speech more than the gate margin below the user's usual level, or far more speech than the phrase can account for. A clearly spoken "Thank you." comes through. The client receives the usual `conversation.item.input_audio_transcription.completed` with `transcript: ""` plus a non-OpenAI field `noise: {"reason": "prompt_leak" | "stock_phrase" | "weak_audio"}`; the item stays in the conversation with an empty transcript and is not sent to the LLM. `ORT_NOISE_FILTER=0` switches this off.
- **Only the primary speaker takes the floor.** The turn detector tracks the level the user speaks at in this session and, once it has heard them, speech-like audio more than `ORT_PRIMARY_MARGIN_DB` (default 10) below that neither starts a turn, nor interrupts the assistant, nor extends an open turn or resets its end-of-turn timer. For such audio the client receives nothing at all: no `speech_started`, no item.
  - A user who moves away from the microphone is not locked out: quiet speech that runs for `ORT_PRIMARY_ESCAPE_MS` (default 2000) without a pause starts a turn anyway (twice that to extend a turn or interrupt the assistant), the reference then follows them down within a handful of turns, and it snaps back the moment they speak at their earlier level.
  - Interrupting the assistant also needs `ORT_BARGE_IN_MIN_SPEECH_MS` (default 250) of continuous speech-like audio.
  - `ORT_PRIMARY_GATE=0` restores the old behaviour. The same knobs can be set per session in `turn_detection` (`primary_gate`, `primary_margin_db`, `primary_escape_ms`, `primary_ceiling_dbfs`, `barge_in_min_speech_ms`).
- **Judging it in production.** `GET /health` has a `noise` object: `transcripts_suppressed` (and per reason), `stt_*` (transcripts the Whisper engine itself returned empty), `gated_onsets`, `gated_barge_ins`, `gated_extensions`, `short_barge_ins`, `escapes`, next to `turns` for scale. `ORT_LOG_LEVEL=DEBUG` logs every gated segment with its level and the gate, and every suppressed transcript with its text.
- **If a quiet participant is being ignored** (many `gated_*`, few `turns`): raise `ORT_PRIMARY_MARGIN_DB` to 13-15 or lower `ORT_PRIMARY_ESCAPE_MS`. **If bystanders still get in** (`escapes` climbing while nobody at the microphone talks): raise `ORT_PRIMARY_ESCAPE_MS` to 3000, or lower the margin to 8.

`tests/noise_sweep.py` reproduces the numbers behind the defaults from the recordings in the repo's `tests/fixtures` (CPU only).

## Limits and exposure

The server is meant to sit behind a tunnel or reverse proxy, so every connection is bounded:

- **Auth.** Set `ORT_API_KEY`. Without it anyone who can reach the port can mint tokens and open sessions. Ephemeral `ek_` tokens stay valid until they expire (`ORT_TOKEN_TTL_S`); a session opened with one outlives the token.
- **Sessions.** `ORT_MAX_SESSIONS` concurrent sessions (default 16); further ones get `session_limit_reached`.
- **Sessions per token.** One `ek_` token holds at most `ORT_MAX_SESSIONS_PER_TOKEN` sessions (default 2, enough for a WebRTC attempt next to its WebSocket fallback). One more closes that token's *oldest* session with `session_replaced`, so a client that reconnects while its old connection is still half-open gets in, and nobody else loses a slot.
  - Tokens minted with the same `X-ORT-Owner: <id>` header on `POST /v1/realtime/client_secrets` share that cap. Send it (for example your own session id) if one end user can obtain several tokens, otherwise they can hold 2 slots per token.
- **Sessions per address.** `ORT_MAX_SESSIONS_PER_IP` (default 8, IPv6 per /64); further ones get `session_limit_reached`. Behind a tunnel or proxy on the same machine or private network, the address is the last `X-Forwarded-For` entry (the one the proxy added). A loopback peer without that header is not limited. Lower it or set 0 if many participants share one NAT.
- **Session lifetime.** `ORT_MAX_SESSION_S` (default 3 h). The client gets an `error` event with code `session_expired`, then the connection is closed.
- **Idle sessions.** `ORT_SESSION_IDLE_TIMEOUT_S` (default 15 min) without any client event, client audio frame or assistant output ends the session with `session_idle_timeout`. A microphone that keeps streaming counts as activity even when it is silent, so a participant working quietly is never cut off; a socket that only answers pings is.
- **LLM spend per session.** `ORT_SESSION_MAX_LLM_REQUESTS` (default 6000; speculative, hedged and re-asked requests count) and `ORT_SESSION_MAX_OUTPUT_TOKENS` (default 500000). Past either, responses end as `failed` with `session_budget_exceeded` (plus one `error` event) and no further LLM request is made. Each request is already bounded by `ORT_CONTEXT_TOKENS` in and 4096 tokens out.
- **Instructions and tools.** `instructions` up to `ORT_MAX_INSTRUCTIONS_CHARS` (default 100000), `ORT_MAX_TOOLS` tools (default 64) of `ORT_MAX_TOOLS_CHARS` JSON in total (default 100000), in `session.update`, `response.create` and when minting.
- **Tool schemas.** `pattern` and `patternProperties` in a client's tool schema are not evaluated (a crafted regular expression could block the server), `format` is not asserted and a `$ref` to a URL is never fetched. Everything else is validated.
- **Tokens and HTTP bodies.** At most `ORT_MAX_TOKENS` unexpired tokens (default 1000; further mints get 429 `token_limit_reached`). HTTP bodies up to `ORT_MAX_HTTP_BODY_BYTES` (default 1 MiB), else 413.
- **Client events.** `ORT_MAX_EVENT_BYTES` per event (default 16 MiB).
- **Input audio.** A client that appends audio faster than the turn detector takes it is slowed down (the server stops reading once 120 s are queued) and nothing is lost; media that cannot wait (WebRTC) is dropped beyond 30 minutes of backlog. Uncommitted audio is capped at `ORT_MAX_INPUT_BUFFER_S`.
- **Output.** A WebSocket client that stops reading is disconnected once 5000 events are queued for it.
- **Errors.** When the LLM fails, the client gets a short code (`llm_error`, `rate_limited`, `insufficient_credits`, ...) and a generic message. The provider's own text is only in the server log.
- **Not limited:** the number of conversation items a session keeps in memory, and input tokens per session beyond the request limit above.

`GET /health` shows the limits and how often each was hit (`sessions_replaced`, `sessions_expired`, `sessions_idle_closed`, `sessions_rejected_*`, `tokens_rejected`, `llm_budget_exhausted`). Setting a limit to 0 switches it off.

## Differences from OpenAI Realtime

- **Speech goes through text.** The model hears your words but not your tone, and it can't laugh or change its voice the way a native speech-to-speech model can.
- **Languages.** Kokoro voices cover English, Spanish, French, Hindi, Italian and Portuguese. Other languages, German for example, use espeak pronunciation with a Spanish voice, which is intelligible but accented. Japanese and Chinese need `misaki[ja]` and `misaki[zh]`.
- **Not implemented:**
  - image input
  - `noise_reduction` (accepted and ignored)
  - the WebRTC sideband `/accept` and `/reject` endpoints
  - per-model LLM routing (every model name maps to the configured LLM)
- **Context window.** `truncation` (`auto` | `disabled` | `retention_ratio` with `token_limits.post_instructions`) trims the oldest items from the LLM request only; the realtime conversation keeps every item. The window is `ORT_CONTEXT_TOKENS` (default 32768).
- **Event timing.** `response.done` arrives when playback ends, not when generation ends, because captions are paced to the audio.
