# ThinkAloud — architecture & API contract

All shapes referenced here are defined in `shared/src/types.ts` (import from `@thinkaloud/shared`).
Standard questionnaires (SUS, SEQ, UMUX-Lite, NASA-TLX, NPS) with exact wording + scoring live in `shared/src/instruments.ts`.
Research notes that drive product decisions: `docs/RESEARCH.md`.

## Processes & origins

| Process | Default | Purpose |
|---|---|---|
| API server (`server/`) | `PORT=4000` | REST API under `/api`, serves `web/dist` SPA in production, `/probe.js` |
| App host (`server/src/apphost`) | `APP_HOST_PORT=4001` | **Separate origin** serving uploaded app builds with the probe injected. Separate origin = uploaded code can never touch platform cookies. |
| Web SPA (`web/`) | Vite `5173` in dev (proxies `/api` → `PORT`) | Researcher dashboard + participant runtime (`/s/:token`) |
| Probe (`probe/`) | built to `probe/dist/probe.js` | IIFE injected into tested apps; talks to the wrapper via `postMessage` |

Env: see [Environment variables](#environment-variables) below and `.env.example`.
Storage: SQLite at `DATA_DIR/thinkaloud.db` (schema in `server/src/db.ts`), files under `DATA_DIR` (see `server/src/lib/paths.ts`).

Server helpers you must use: `server/src/lib/http.ts` (`HttpError`, `parse(zodSchema, body)`), `server/src/lib/auth.ts` (`requireUser`, `assertStudyAccess`, `assertChildAccess`, `assertParticipant`), `db`/`tx`/`json` from `server/src/db.ts`, `config` from `server/src/lib/config.ts`. IDs: `newId('prefix')` from shared. Express 5 (async handlers may throw).
Web helpers: `web/src/lib/api.ts` (`api.get/post/patch/put/del`, throws `ApiError`), `web/src/lib/hooks.ts` (`useAsync`, `useInterval`, `formatMs`, `timeAgo`), UI kit `web/src/ui/index.tsx` (+ `ui/toast.tsx` `useToast`). Icons: `lucide-react`. Styling: Tailwind v4, brand color `brand-*`.

Row → API object mapping: snake_case columns → camelCase fields; JSON TEXT columns parsed; INTEGER booleans → boolean.

## Auth (done) — `server/src/routes/auth.ts`
- `POST /api/auth/signup {email,password(min 8),name}` → 201 `{token, user}` (also sets the `ta_auth` httpOnly cookie)
- `POST /api/auth/login {email,password}` → `{token, user}`. `token` is the bearer token a cross-origin front end sends as `Authorization: Bearer <token>` (see `docs/DEPLOY.md`, "Cross-origin details"); same-origin clients can ignore it and rely on the cookie.
- `login`, `signup` and `google` share one rate limit per client: `AUTH_RATE_LIMIT` requests per 10 minutes (default 30 in production, 1000 otherwise).
- `GET /api/auth/providers` → `{google: {clientId, oneTap} | null}` (public; `null` when `GOOGLE_CLIENT_ID` is unset)
- `POST /api/auth/google {credential}` (GIS ID token) → `{token, user, created}`; 201 when a new account was created. 401 bad/expired/wrong-audience token, 403 unverified Google email, 409 email already linked to another Google account, 404 not configured
- `POST /api/auth/logout` → `{ok}`
- `GET /api/auth/me` → `{user}` | 401

## Studies / protocols / variants / links — `server/src/routes/studies.ts` (core)
All require auth + ownership.
- `GET /api/studies` → `{studies: (Study & {sessionCount, completedCount, variantCount, lastSessionAt})[]}`
- `POST /api/studies {name, description?, template?: 'starter'|'blank'}` → `{study}`. Creates: protocol "Protocol A" (`starterProtocol(name)` or `emptyProtocol`), variant "A" (protocol, no app), one auto-assign link "Main link".
- `GET /api/studies/:id` → `{study, protocols: ProtocolRecord[], apps: AppBuild[], variants: Variant[], links: (StudyLink & {url, sessionCount})[]}` — link `url` = `${PUBLIC_URL}/s/${token}`.
- `PATCH /api/studies/:id {name?, description?, status?}` → `{study}`. Setting `status:'live'` validates (≥1 active variant, every active variant's protocol has ≥1 step, every variant app is `ready` if set) else 400 with `details: string[]`. With billing on (`docs/BILLING.md`) it answers 402 `{billing: true, reason}` when the account has no plan that can run sessions.
- `DELETE /api/studies/:id`
- `POST /api/studies/:id/protocols {name, protocol?}` → `{protocol: ProtocolRecord}`
- `PUT /api/protocols/:pid {name?, protocol}` → `{protocol: ProtocolRecord}` (validated with zod `ProtocolSchema` in `server/src/lib/protocolSchema.ts`)
  - `Protocol.observations?: ObservationItem[]` (hidden observation checklist, see below) and `Protocol.requirements?: {desktopOnly?: boolean}` are optional and stored only when used: a protocol without them is saved byte-for-byte as before. Unlike task success rules (a bad one is dropped), a bad observation fails the save with 400: duplicate explicit ids, more than 40 items / 12 rules per item, an unknown rule type, an empty rule, a `hover_matches` / `click_matches` without `selector` and `text`, `minMs` outside 100–60000, a selector containing `<`, `{`, `}` or a line break, or a `said_matches` / `url_matches` pattern that is empty, longer than 200 characters, not a valid JavaScript regular expression, or a repeated group that itself repeats (`(a+)+`, `(\w+\s?){2,}`: catastrophic backtracking). Missing ids are generated from the label (slug, made unique); `steps` keeps only ids of steps that exist.
- `POST /api/protocols/:pid/duplicate` → `{protocol}` ; `DELETE /api/protocols/:pid` (400 if used by a variant)
- `POST /api/studies/:id/variants {name, protocolId, appId?, weight?}` → `{variant}` ; `PATCH /api/variants/:vid {name?, protocolId?, appId?, weight?, active?}` ; `DELETE /api/variants/:vid`
- `POST /api/studies/:id/links {name, variantId?, maxParticipants?, expiresAt?, redirectUrl?}` → `{link}` ; `PATCH /api/links/:lid {...same, active?}` ; `DELETE /api/links/:lid`
- `GET /api/studies/:id/preview-url?variantId=` → `{url}` = `${PUBLIC_URL}/s/<main link token>?preview=1&variant=<vid>`
- `GET /api/studies/:id/readiness[?probe=0]` → `ReadinessReport` `{items, canPublish, checkedAt}` (`shared/src/readiness.ts`): the pre-publish checklist. Errors block Go live; warnings ask "publish anyway?". Unless `probe=0`, it loads the variants' app paths through the local app host and checks that the voice service answers.

## Consent form & demographics — `server/src/routes/consent.ts`
All require auth + ownership. The consent form (`ConsentForm` in shared types) is stored per study.
- `GET /api/studies/:id/consent` → the form plus its uploaded-document metadata ; `PUT /api/studies/:id/consent {…form}` saves it (same response)
- `POST /api/studies/:id/consent/document` — multipart `file` (PDF, Word, text, Markdown or HTML, max 10 MB; 413 above that). The extracted text becomes the form text and the original is kept for participants to download. 201 with the form. `GET …/consent/document` downloads the original (always as an attachment, never rendered) ; `DELETE …/consent/document` removes it.
- `POST /api/studies/:id/consent/check {…form, ai?: boolean}` → consent issues (rule-based, plus an AI review when `ai` is not `false` and a key is configured)
- `POST /api/studies/:id/consent/rewrite {text}` → `{text, changes: string[]}` (AI plain-language rewrite; 503 without `OPENAI_API_KEY`)
- `GET /api/studies/:id/demographics?includePreview=0` → `{sessions, withInfo, breakdowns}` for the participant-info fields of the consent form

## AI helpers — `server/src/routes/ai.ts` (core)
Auth required. OpenAI Responses API with JSON-schema structured output (`config.textModel`). Graceful 503 if no key.
- `POST /api/ai/generate-protocol {goal, productName, productContext?, audience?, durationMinutes?, taskCount?, includeSUS?, style?: ModerationStyle, appUrl?}` → `{protocol: Protocol}` (always valid against ProtocolSchema; neutral, non-leading task wording; never reveals the solution path)
- `POST /api/ai/refine-protocol {protocol, instruction}` → `{protocol, changes: string[]}`
- `POST /api/ai/review-protocol {protocol}` → `{issues: {stepId?, severity:'high'|'medium'|'low', message, suggestion}[]}` — methodology lint (leading questions, double-barreled, task reveals answer, missing success criteria…)

## Participant API — `server/src/routes/participant.ts` (core). Public.
Session calls authenticate with header `X-Session-Secret: <secret>` (or `?secret=` for `sendBeacon`).
Status codes of session calls: `403` wrong / missing secret or unknown session; `410 {reason:'withdrawn'}` for every call on a withdrawn session; `409 {reason:'ended', status}` for calls that need a running session (resume, realtime-token) once it is completed / abandoned; `410 {reason:'ended', status}` for uploads (events, rrweb, audio) that arrive more than `SESSION_LATE_UPLOAD_GRACE_MINUTES` (10) after the session ended. `410`, `403` and `404` are permanent: the client stops uploading instead of retrying (`web/src/participant/eventQueue.ts`); a `413` batch is split, a single oversized event dropped.
- `GET /api/p/links/:token` → `PublicLinkInfo` (404 unknown token). Carries `requirements: {desktopOnly: true}` when the protocol asks for a desktop / laptop (absent otherwise); never the observation checklist. The landing page checks the device before consent (`web/src/participant/deviceKind.ts`: phone / tablet user agent incl. iPadOS posing as a Mac → no; otherwise a mouse or trackpad must be present, `(any-hover: hover) and (any-pointer: fine)`, so a touch-screen laptop passes; a phone-sized screen fails even with a desktop user agent) and shows "This study needs a desktop or laptop computer with a mouse or trackpad" with a copy-link button instead of the landing page — no session is created, so nothing counts against `maxParticipants`. The owner's preview gets a dismissible warning instead.
- `GET /api/p/links/:token/consent-document` → the researcher's original consent document as a download (404 when none was uploaded or the consent form is off)
- `POST /api/p/links/:token/sessions StartSessionRequest` → `StartSessionResponse`. Assigns variant: link.variantId, else balanced by `count/weight` (non-preview, non-withdrawn sessions) across active variants. Applies `randomizeTasks` (shuffle task steps; each task keeps its position *slots*, non-task steps fixed). Snapshots protocol + steps into the session. `appUrl` = app.url (ready) or null. Status `consented`. Preview sessions (`preview:true`) allowed when study is draft only if caller owns the study. Age gate: when `protocol.consent.ageGate` is on, the server refuses the start with `400 {reason:'age_not_confirmed'}` unless `consent.ageConfirmed` is true or the consent form collected an age that passes its minimum (under-age stays `403 {reason:'under_age'}`) — with or without a consent form, also when the form's age field is optional and left blank. Desktop-only (`protocol.requirements.desktopOnly`): a soft backstop for clients that skip the landing-page check — `409 {reason:'desktop_required'}` and nothing stored, only when the device sent is unmistakably a phone (phone user agent or `uaMobile`, short screen side < 600 px, and not `finePointer`); tablets, odd user agents and missing data are accepted, previews are never refused. `device` accepts three optional fields from newer clients: `finePointer` (a mouse / trackpad is present), `maxTouchPoints`, `uaMobile`.
- `POST /api/p/sessions/:sid/begin` → `{startedAt}` (status `in_progress`, idempotent)
- `GET /api/p/sessions/:sid/resume` → `ResumeSessionResponse` = `StartSessionResponse` without `secret`, plus `{now, startedAt, progress: SessionProgress}`. Read-only and repeatable. Lets the browser that started a session continue the SAME session after a reload or a reopened tab (the client keeps only `{sessionId, secret, stepIndex}` in `localStorage` under `ta:session:<link token>`, never in the URL, for 2 h after the last activity; previews are not remembered). The server is authoritative: `progress.stepIndex` is the index of the last `step.enter` event (-1 intro, `steps.length` closing), `completedStepIds` the steps before it, `answers` / `taskResults` what is stored, `currentTask` `{stepId, startedAt, activeMs}` for a task that was running (time up to the last stored event; the time the page was gone does not count), `skippedQuestionIds` the current step's `question_skipped` observations, `nextEventSeq` = last stored `seq` + 1 + 1000 (the gap keeps a late upload of the old page from colliding), `nextRrwebSeq` the next chunk number, `audioTrack` the track for the new recording (`mixed`, then `mixed_r1`, `mixed_r2`, …: a new MediaRecorder is a new WebM file, aligned by its own `media.audio_start {t, track}`), `resumeCount`, `lastActivityAt`, and `observed?: {id, stepId}[]` — the observation checklist hits already logged, which the resumed page does not log again (absent when there are none). Not resumable: `410` withdrawn, `409 {reason:'ended'}` completed / abandoned, `409 {reason:'expired'}` idle longer than `SESSION_RESUME_WINDOW_MINUTES` (120), `409 {reason:'not_resumable'}` no protocol snapshot. The resumed client logs `session.resumed {mode, stepIndex, gapMs, count, audioTrack}` (not a second `session.start`), continues `seq` at `nextEventSeq` and `t` from the original `startedAt`, and restarts the current step: completed steps are never entered again, saved answers are never asked again, a task whose outcome is recorded continues with its remaining questions, a running task is announced again and logs a second `task.start {resumed:true, priorMs}` whose `startedAt` is moved back by the time already spent (so the time limit and `durationMs` include it; at least 30 s are left). Re-entered steps log `step.enter {resumed:true}`.
- `POST /api/p/sessions/:sid/events {events: SessionEvent[]}` → `{ok, accepted}`. Idempotent on `(sessionId, seq)` (INSERT OR IGNORE). Side effects: `task.end` (data: `{outcome, source, startedAt, endedAt, durationMs, evidence?}`) upserts `task_results`; `answer` (data: `Answer` fields minus sessionId) upserts `answers`; `eyetracking.calibrated` (`{errorPx}`) sets `sessions.gaze_error_px`. Any `kind` up to 64 characters is stored, so `app.hover` and the checklist's `observation` payload need no special handling.
- `POST /api/p/sessions/:sid/rrweb?seq=N` body `{events: unknown[]}` → stored `DATA_DIR/sessions/<sid>/rrweb-<seq padded 6>.json`
- `POST /api/p/sessions/:sid/audio?seq=N&track=mixed|mic` (after a resume `mixed_r1`, `mixed_r2`, …) raw body (`Content-Type: audio/webm`), up to 20MB → `audio-<track>-<seq padded 6>.webm`
- `POST /api/p/sessions/:sid/realtime-token {provider?: 'openai'|'openrealtime'}` → `RealtimeTokenResponse` `{value, expiresAt, model, voice, transcription, callsUrl, provider, providers?, iceServers?, transport?, wsUrl?}`. Mints an ephemeral key at the realtime backend (`POST <base>/realtime/client_secrets`, where `<base>` is `REALTIME_BASE_URL` or `https://api.openai.com/v1`) with `session: {type:'realtime', model, reasoning?: {effort}, audio:{input:{transcription:{model: transcribeModel, language, prompt}, noise_reduction:{type:'near_field'}, turn_detection:{type:'semantic_vad', eagerness:'low', create_response:false, interrupt_response:true}}, output:{voice: protocol.moderation.voice}}}` (the participant runner decides when a turn has ended and requests every response itself). Instructions + tools are sent by the client via `session.update` (see `shared/src/moderator.ts`). `provider` is honoured only in the owner's preview (it switches between a self-hosted server and OpenAI when both are configured; `providers` lists the choices); real participants always get the server's default backend. For a self-hosted backend the response also carries `iceServers` (`REALTIME_ICE_SERVERS`), `transport` (`REALTIME_TRANSPORT`) and, unless the transport is `webrtc`, `wsUrl`. Errors: 503 nothing configured or backend unreachable, 502 backend refused, 429 too many connections for the session, 409 `{reason:'unavailable'}` when billing does not allow sessions — checked on every mint (first connection, reconnect, resume), so a running session gets no further voice connection once the owner's allowance or spend cap is reached (its client continues on screen). Every mint also marks metered voice time; a mint after the session's usage was already recorded (idle sweep) opens a new usage segment starting at that mint (`sessions.voice_segment`; `usage_events` is `UNIQUE(session_id, kind, segment)`), so voice used after the sweep is billed as a further usage row and counts towards the allowance and the spend cap while it runs.
- `POST /api/p/sessions/:sid/complete {status: 'completed'|'abandoned'}` → `{ok, redirectUrl}` (idempotent; `abandoned` is also sent when someone presses "Not your session? Start a new one" on the resume screen)
  - `endedEarly: true` (with `status: 'completed'`): the participant chose **Finish early** — the remaining steps are skipped and everything recorded is kept. Stored as `sessions.ended_early` (migration 12) → `Session.endedEarly`; the results UI shows such a session as "Finished early". A `session.end` event with `data.endedEarly: true` sets the same flag (covers a lost completion call).
- Session events added for pausing and leaving (all stored like any other event):
  - `session.paused` `{source: 'button'|'voice', stepIndex, reason?}` / `session.resumed_from_pause` `{pausedMs, stepIndex, source, via?}` — the participant's own pause (the Pause button, or the moderator's `pause_session` tool). While paused the microphone track is disabled (nothing is listened to, transcribed or recorded as their speech), the moderator is silent and no task time runs: `task.end.startedAt` is shifted by the paused time, exactly as for an offline pause, so `durationMs` excludes it.
  - `session.finish_early` `{source: 'button'|'voice', stepIndex, stepId, remainingSteps}` — followed by `task.end {outcome: 'abandoned'}` for a task that was running and by `session.end {status: 'completed', endedEarly: true, source}`.
  - `eyetracking.disabled` `{reason: 'poor_calibration'|'skipped'|'unavailable', errorPx?, attempts?}` — eye tracking was agreed to but is not used; the server sets `consent.eyeTrackingEffective = false` and clears `gazeErrorPx`. No `gaze` events exist for such a session. A calibration counts as poor above 150 px mean validation error, or above 10 % of the viewport diagonal when that is more (`calibrationVerdict` in shared/pacing.ts); the participant may try again twice.
  - Observations (`observation` with `data.kind`): `question_watchdog` (a direct question got no reply within ~6 s; the runner asked for it), `intro_continued` (the rest of a cut-off intro was said), `muted_hold` (a spoken question is held while the microphone is muted instead of being skipped for silence).
- Protocol: `moderation.taskWrapUp` (boolean, optional, default `true`). `false` turns off the automatic "How do you feel that went?" after "I'm done": the outcome is judged at once and the post-task questions follow.
- `POST /api/p/sessions/:sid/withdraw` → deletes events/answers/results/files, status `withdrawn`.

Client → realtime backend: WebRTC `POST <callsUrl>` (OpenAI: `https://api.openai.com/v1/realtime/calls`; self-hosted: `REALTIME_PUBLIC_URL` + `/realtime/calls`) with SDP offer, `Authorization: Bearer <ephemeral value>`, data channel `oai-events` (see reference implementation notes in `docs/REALTIME.md`). A self-hosted OpenRealtime server can also be reached over a WebSocket (`wsUrl`), which is the default transport for it.

`GET /api/health` (public) → `{ok, appHostUrl, realtimeUrl, ai}`; the tunnel sync (`scripts/deploy/tunnel-sync.mjs`) reads it.

## Builds & app host — `server/src/builds/*`, `server/src/apphost/*` (builds agent)
- `POST /api/studies/:id/apps` — multipart (`file`: .zip of a project or of a built `dist/`, `name`, optional `subdir`, `env` (JSON object string), `buildCommand`, `outputDir`, `startCommand`, `mode`, `nodeVersion`) **or** JSON `{name, url, proxy?}` (external site; with `proxy:true` the URL must resolve to a public address unless `ALLOW_PRIVATE_PROXY=1`) **or** JSON `{name, gitUrl, branch?, subdir?, env?, buildCommand?, outputDir?, startCommand?, mode?, nodeVersion?}` → `{app: AppBuild}`; build runs async. `gitUrl` is https, or `git@host:owner/repo.git` / `ssh://…` when SSH clones are enabled (`GIT_ALLOW_SSH`, default on outside production; uses the server's SSH key).
- `GET /api/apps/:id` → `{app}` (uploads/git also carry `buildSettings`; server apps carry `runtime: {state, error?, container?}`) ; `GET /api/apps/:id/log` → text/plain (server apps: build log + `── Server: <state> ──` + the container's last 200 output lines) ; `POST /api/apps/:id/rebuild` ; `DELETE /api/apps/:id` (also removes a server app's container)
- `PATCH /api/apps/:id {name?, url?, proxy?, env?, buildCommand?, outputDir?, startCommand?, mode?, nodeVersion?}` — build settings are stored in `meta.json` and apply to the next build (call rebuild). `null` or `""` clears a setting; `env` replaces the whole map (`{}` / `null` clears). `mode`: `auto` | `static` | `server`. Env names must match `[A-Za-z_][A-Za-z0-9_]*` (max 100). Values are passed to Docker via the process environment and never written to the log.
- `GET /api/apps/:id/snippet` → `{html}` script tag for externally hosted apps: `<script src="${PUBLIC_URL}/probe.js" async></script>`
- App host (separate origin) serves ready builds at `app.url` with `probe.js` injected into every HTML response, SPA fallback (page loads only; `fetch()` of a missing path gets a JSON 404), correct MIME, no-cache for HTML. Server apps (`next-server`, `node-server`) are reverse-proxied to their container, with the probe injected only into HTML documents. See `server/src/apphost/README.md` and `docs/COMPATIBILITY.md`.

## Probe ↔ wrapper bridge
`ProbeToHost` / `HostToProbe` in shared types. Probe posts to `window.parent` (target `*`), host validates `event.source === iframe.contentWindow` and `data.source === 'thinkaloud-probe'`. Probe sends `hello` on load, `heartbeat` every 1s, batched `events` every ~500ms, batched `rrweb` every ~2s (only after `config.recordScreen`), answers `dom_query`. Apps may call `window.ThinkAloud.track(name, data)` → `app.custom`.

Additive since 0.1 (older probes ignore the message, older hosts ignore the fields):
- Host → probe `{type:'focus'}`: the probe calls `window.focus()` so the page has keyboard focus (arrow keys / Page Down scroll it without a click first). The wrapper sends it — together with `iframe.focus()` — when a step shows the app and after the participant used one of its own controls, never while they type in a wrapper field. Probes that predate the message ignore it (the iframe still gets focus).
- Host → probe `{type:'watch', selectors: {selector, hoverMs?}[]}` (re-sent on every `hello`, replaces the previous list, ≤ 80 entries; invalid selectors are skipped): CSS selectors the host wants events tagged with. From then on every `app.click` and `app.hover` carries `watch: string[]` — the watched selectors the element is, or is inside (`Element.closest`), possibly empty.
- `app.hover` (`HoverData`): `{el: ElementDescriptor, dwellMs, x, y, vw, vh, path, watch?, region?}`. Emitted when the pointer has stayed on the same innermost element for 400 ms, and — for a watch entry with `hoverMs` — when it has stayed inside an element matching that selector for `hoverMs` (`region: true`, `el` = the matching element; moving between its children does not restart the dwell). One event per element per dwell; the same innermost element is not reported again within 5 s; at most 30 innermost + 30 region events per minute. The `mousemove` listener only stores the event target (no layout reads); a 100 ms timer does the rest. `el.text` follows `describe.ts` (nothing from `.rr-mask` / `.rr-block` / `.rr-ignore` regions, never a field value). Hover events are stored but never fed to the moderator. They do not count as "activity" for the silence nudges, but — like scrolling, pointer movement, clicks, typing and navigation — they mean the participant is not stuck: an assistance-ladder prompt needs 15 s without speech AND without any of these (`stuckPromptAllowed` in shared/pacing.ts; also never in the first 45 s of a task and at least 60 s after the previous prompt).

## Observation checklist (`Protocol.observations`)
A hidden, protocol-level checklist of things the researcher wants to know whether participants do unprompted. Types in `shared/src/types.ts`, limits and scoping in `shared/src/observations.ts`, evaluation in `web/src/participant/observations.ts`, results in `server/src/analytics/observations.ts`.

```ts
interface ObservationItem { id: ID; label: string; description?: string; steps?: ID[]; rules: ObservationRule[] }
type ObservationRule =
  | { type: 'click_matches'; selector?: string; text?: string }
  | { type: 'hover_matches'; selector?: string; text?: string; minMs?: number }   // default 400
  | { type: 'url_matches'; pattern: string }
  | { type: 'element_visible'; selector: string }
  | { type: 'text_visible'; text: string }
  | { type: 'said_matches'; pattern: string }
  | { type: 'custom_event'; name: string };
```
- ANY rule matching marks the item observed. Only the first match per (item, step) is logged.
- Scope: `steps` lists step ids — the item is watched while one of them is the current step (for a task: until its outcome is recorded; post-task questions do not count). Empty / absent = whenever the tested app is on screen (tasks, and instruction / interview steps with `showApp`). Never during the intro or closing. Every rule except `said_matches` also needs the app on screen.
- `selector` (click / hover): a real CSS selector, evaluated in the app by the probe with `closest()` — it matches when the clicked / hovered element is that element OR anywhere inside it. With a probe that predates the `watch` message, clicks fall back to the task-rule matcher (the selector is compared with the reported element descriptor; no ancestors) and hovers are not reported at all.
- `text` (click / hover): case-insensitive substring, whitespace collapsed, of the element's visible text (first 120 characters) or `aria-label`. For a click it is the clicked element resolved to its nearest interactive ancestor (as for task rules); for a hover the innermost element under the pointer or, with a `selector`, also the element matching the selector. `selector` and `text` together must both match.
- `hover_matches.minMs`: how long the pointer must stay (default 400, 100–60000). With a selector the time inside the matching element counts, whatever is hovered within it.
- `url_matches`: JavaScript regular expression (case-sensitive, like task rules) tested against the app's `pathname + search + hash` on every navigation the participant causes (the runner's own jump to a step's start page is ignored).
- `element_visible` / `text_visible`: polled in the app every 2 s (`dom_query`): the element / text was on screen at some point. `text_visible` is a case-insensitive substring of the page text.
- `said_matches`: JavaScript regular expression, always case-insensitive, ≤ 200 characters, tested against each final participant transcript (noise excluded) and each typed reply — the first 2000 characters of it.
- `custom_event`: the app called `window.ThinkAloud.track(name)` with exactly this name.
- Silent: a match is never told to the moderator model or shown to the participant, and never changes task success, the completion score, nudges or the assistance ladder.

A match is logged as an `observation` event (that kind is shared with other runner notes: checklist hits are the ones with `data.kind === 'checklist'`), `stepId` = the step, `t` = the time of the match:
```ts
interface ObservationHitData {
  kind: 'checklist'; id: ID; label: string; stepId: ID;
  rule: ObservationRule['type']; t: number;      // ms since session start
  detail: string;                                // ≤ 160 chars: element text or selector, the URL, the words matched, the event name
  afterAssist: boolean;                          // a task.assist or a moderator follow-up / probe already happened in this step
  phase?: 'briefing' | 'active';                 // task steps
}
```
Analytics treat a hit as `afterAssist` when the flag is set or the event log has a `task.assist` / `moderator.probe` of the same step at or before it (a reloaded page no longer knows about earlier hints), and count a second hit of the same (item, step) once.

## Analytics — `server/src/analytics/*` (analytics agent)
- `GET /api/studies/:id/analytics?includePreview=0&level=0.9` → `StudyAnalytics`, plus `observations: {id, label, description?, n, observed, organic, variants: {variantId, name, n, observed, organic}[]}[]` (`[]` without a checklist): per observation item, `n` = sessions that reached a step the item is watched in (or have a hit), `observed` = those with a hit, `organic` = those with a hit that was not after a hint. Items come from the variants' current protocols first, then any only found in session snapshots.
- `GET /api/studies/:id/sessions` → `{sessions: (Session & {variantName, durationMs, tasksSucceeded, tasksTotal, sus?})[]}`
- `GET /api/sessions/:sid` → `{session, steps, protocol, events: SessionEvent[] (excluding mouse/gaze), taskResults: TaskResult[], answers: Answer[], notes, hasReplay, audioTracks: string[], observations}` — `observations: {id, label, description?, stepIds, reached, observed, organic, hits: {stepId, stepTitle, t, rule, detail, afterAssist}[]}[]`: the session's checklist from its own protocol snapshot (one hit per step, earliest first; `[]` without a checklist).
- `GET /api/sessions/:sid/replay` → rrweb events array (merged chunks) ; `GET /api/sessions/:sid/audio?track=mixed` → concatenated webm ; `GET /api/sessions/:sid/points?kind=mouse|gaze`
- `PUT /api/sessions/:sid/tasks/:stepId {outcome}` → researcher override (source `researcher`)
- `POST /api/sessions/:sid/notes {t, text, tags}` → `{note}` ; `PATCH /api/notes/:nid {t?, text?, tags?}` ; `DELETE /api/notes/:nid` ; `DELETE /api/sessions/:sid`
- `GET /api/studies/:id/heatmap?stepId&path&kind=click|gaze|mouse` → points + representative rrweb snapshot reference
- `POST /api/studies/:id/synthesis` → `Synthesis` (AI, evidence-cited, quotes verified against transcripts) ; `GET /api/studies/:id/synthesis` → latest | null
- `GET /api/studies/:id/export?format=csv|json&table=sessions|tasks|answers|events` (+ `includePreview=1`, `includePoints=1`, `excludePii=1`). The sessions table gets two columns per observation item when any session has a checklist: `obs_<id>` (1 observed, 0 not) and `obs_<id>_organic` (1 observed before any hint); both are empty for a session that never reached a step the item is watched in.

## Billing — `server/src/billing/*`
`GET /api/billing/plans` (public), `GET /api/billing`, `POST /api/billing/checkout`, `POST /api/billing/portal`, `POST /api/billing/end-trial`, `PATCH /api/billing/settings` and the Stripe webhook `POST /api/billing/webhook` (raw body, signature-verified, mounted before the JSON parser and the CSRF guard). All inert (404, or `{enabled:false}` for plans) unless `STRIPE_SECRET_KEY` is set. Contract and setup: `docs/BILLING.md`.

## Web routes
- `/` landing (logged-out) or redirect `/studies`; `/login`; `/signup`
- `/studies` list; `/studies/:studyId` workspace with tabs: overview, protocol(s) `/studies/:studyId/protocols/:protocolId`, app builds, variants (A/B), recruit (links), results `/studies/:studyId/results/*` (rendered by `web/src/analytics/ResultsRoutes.tsx`, which owns nested routes incl. `/studies/:studyId/results/sessions/:sessionId`)
- `/s/:token` participant runtime (`?preview=1&variant=…` for researcher preview). Any extra query params are captured as `urlParams` (Prolific `PROLIFIC_PID`, etc.).

## Environment variables

Read at startup from the process environment; `npm start` / `npm run dev` also load the repo's `.env` (`--env-file-if-exists`), and a variable that is already set in the environment wins over the file, even when it is set to an empty string.

| Variable | Default | |
|---|---|---|
| `PORT` / `APP_HOST_PORT` | `4000` / `4001` | API (+ SPA) and app-host listen ports. |
| `PUBLIC_URL` | `http://localhost:$PORT` | Origin researchers and participants use; participant links, Stripe return URLs and the probe snippet are built from it. Always a CORS origin. |
| `APP_HOST_URL` | `http://localhost:$APP_HOST_PORT` | Public origin of the app host. |
| `APP_HOST_ROUTING` | by URL | `subdomain` (`app-<id>.<host>`, needs wildcard DNS) or `path` (`<host>/a/<id>/`). See `server/src/apphost/README.md`. |
| `APP_FRAME_ANCESTORS` | `*` | `frame-ancestors` the app host allows for hosted apps. |
| `CORS_ORIGINS` | (none) | Extra front-end origins allowed to call the API cross-origin (comma list). |
| `TRUST_PROXY` | loopback + private ranges | Express `trust proxy`: `true`, `false`, a hop count, or a comma list of CIDRs/presets. |
| `AUTH_RATE_LIMIT` | `30` prod / `1000` dev | Login + signup + Google requests per client per 10 minutes. |
| `SESSION_RATE_LIMIT` | `300` prod / unlimited dev | Participant session starts per client IP per 10 minutes. |
| `AI_RATE_LIMIT` | `120` prod / unlimited dev | AI helper calls (protocol tools, consent check/rewrite) per signed-in user per hour. |
| `SESSION_SECRET` | `dev-secret` | Set a real one in production. |
| `DATA_DIR` | `./data` | SQLite database, builds, recordings (relative to the repo root). |
| `NODE_ENV` | | `production` serves `web/dist` from the API and tightens defaults. |
| `OPENAI_API_KEY` | (unset) | Voice moderation through OpenAI and all AI text features. Without it AI routes answer 503. |
| `OPENAI_REALTIME_MODEL` / `_VOICE` / `_REASONING_EFFORT` | `gpt-realtime-2` / `marin` / `low` | Realtime session settings. |
| `OPENAI_TRANSCRIBE_MODEL` | `gpt-4o-transcribe` | Input transcription model. |
| `OPENAI_TEXT_MODEL` | `gpt-5-mini` | Protocol generation, reviews, synthesis. |
| `REALTIME_BASE_URL` | OpenAI | Self-hosted realtime server (`openrealtime/`), e.g. `http://localhost:8787/v1`. |
| `REALTIME_PUBLIC_URL` | `REALTIME_BASE_URL` | What participants' browsers reach for the SDP exchange / WebSocket. |
| `REALTIME_API_KEY` | `OPENAI_API_KEY` | Key the server presents to the realtime backend when minting tokens. |
| `REALTIME_ICE_SERVERS` | (none) | Comma list of `stun:`/`turn:` URLs handed to participants (self-hosted only). |
| `REALTIME_TRANSPORT` | `websocket` | Self-hosted only: `websocket`, `auto` (WebRTC, then WebSocket if ICE fails) or `webrtc`. |
| `BUILD_MODE` | `docker` | `docker` (builds in containers) or `local` (builds on the host; only for trusted uploads). |
| `BUILD_IMAGE`, `BUILD_MEMORY`, `BUILD_CPUS`, `BUILD_CONCURRENCY`, `BUILD_TIMEOUT_MS`, `BUILD_LOG_MAX_MB` | auto, `8g`, `2`, `2`, 15 min, `20` | Build container image and limits. |
| `RUN_MEMORY`, `RUN_CPUS`, `RUN_START_TIMEOUT_MS` | `1g`, `1`, 180 s | Limits for server-type test apps (`ta-app-*` containers). |
| `BUILD_NETWORK_ISOLATION` | `on` (docker mode) | Build and server-app containers run on an isolated Docker network and reach only the public internet, through an egress gateway container. `off` puts them on Docker's default bridge, where they can reach services on the host and the LAN. If isolation is on and cannot be set up, builds and app starts fail instead of running unrestricted. Details: `server/src/apphost/README.md`. |
| `BUILD_NETWORK_NAME`, `BUILD_NETWORK_SUBNET` | `ta-sandbox`, picked by Docker | Name of the isolated network (the gateway container is `<name>-egress`) and its IPv4 subnet. Give each server instance on one machine its own name. |
| `BUILD_EGRESS_IMAGE`, `BUILD_EGRESS_NETWORK` | `node:22`, `bridge` | Image the egress gateway runs in, and the Docker network it uses to reach the internet. |
| `MAX_UPLOAD_MB` | `1024` | Largest app zip accepted. |
| `SESSION_MAX_UPLOAD_BYTES` / `SESSION_MAX_EVENT_BYTES` | 2 GB / 256 MB | Per-session caps on stored recording files and on event data. |
| `SESSION_RESUME_WINDOW_MINUTES` | 120 | How long after its last activity a running session can be continued after a reload / reopened tab. |
| `SESSION_LATE_UPLOAD_GRACE_MINUTES` | 10 | How long an ended session still accepts late event / recording uploads. |
| `GIT_ALLOW_SSH` | on outside production | `1` allows `git@…` / `ssh://` clones with the server's SSH key. |
| `ALLOW_PRIVATE_PROXY` | off | `1` lets proxied URL apps resolve to private addresses (development only). |
| `GOOGLE_CLIENT_ID`, `GOOGLE_ONE_TAP` | (unset) | "Sign in with Google" (`docs/DEPLOY.md`). |
| `STRIPE_*`, `BILLING_*` | (unset) | SaaS billing, off unless `STRIPE_SECRET_KEY` is set (`docs/BILLING.md`). |

## Human-moderated sessions

A participant link with `mode: "moderated"` (`POST /api/studies/:id/links`, `PATCH /api/links/:lid`) starts sessions that a
person runs: no AI voice. The participant page records as usual (audio, replay, clicks, mouse, gaze), shows the current
task, and has speech transcribed by the self-hosted speech server only (a listen-only connection that never requests a
response, so no language model is called; without a self-hosted server there is no live transcript).

| Call | Who | What |
|---|---|---|
| `POST /api/studies/:id/moderator-link` | owner | Create or rotate the study's moderator link → `{ url }` (`/m/:token`) |
| `DELETE /api/studies/:id/moderator-link` | owner | Turn it off |
| `GET /api/m/:token` | anyone with the link | Study name, moderated participant links, sessions (`ModeratorOverview`) |
| `GET /api/m/:token/sessions/:sid` | anyone with the link | Script, live state, notes, checklist hits, activity feed (`ModeratorSessionDetail`) |
| `POST /api/m/:token/sessions/:sid/commands` | anyone with the link | `{ command: ModeratorCommand }` — next / prev / goto, task start / end / reopen, hint given, answer, note, pause / resume, reload app, finish |
| `POST /api/p/sessions/:sid/sync` | participant page | Reports `ModeratedLiveState`, returns undelivered commands (`ack` = last one carried out); every 1.5 s |

The moderator link is the only credential: whoever has it can see and run every session of the study. Task outcomes the
moderator records are stored with `source: "researcher"`. `Protocol.moderatedIntro` is the intro a person reads out (the
console shows it instead of `intro`). Tests: `server/src/routes/moderator.test.ts`, `tests/e2e/moderated.spec.ts`.

## Instruction steps that run the app's own guided tour

`endWhenClosed` (CSS selector, with `showApp`) ends an instruction step once that element has appeared in the app and closed again. `exploreSeconds` is then the longest it may take; if the element has not appeared after 45 s the session goes on. The AI moderator stays quiet meanwhile; in a human-moderated session the moderator decides when to go on. Logged as `observation` events `overlay_opened`, `overlay_closed` (`openMs`) and `overlay_missing`. Test and example: `tests/e2e/guided-tour.spec.ts`.
