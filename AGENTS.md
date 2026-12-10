# Working on ThinkAloud

```bash
npm install
npm run typecheck && npm test && npm run build      # offline, under two minutes
npm run dev                                         # http://localhost:5173
npx playwright test tests/e2e/participant-mock.spec.ts   # participant runtime against a local voice mock
npm run harness -- --scenario novice                # a synthetic participant runs a whole study
```

Rules
- Never call OpenAI, OpenRouter or Stripe from tests or scripts. Tests blank the keys. Do not set `ALLOW_OPENAI_IN_TESTS` unless the user asks: it costs money.
- Never commit recordings, transcripts, participant links or live study protocols. They go in `data/`, which is ignored.
- `shared/` is the contract between server and web. Change the type there first; `npm run typecheck` then shows what else has to follow.
- The moderator must stay neutral. If you change `shared/src/moderator.ts`, run `server/src/lib/moderatorTurns.test.ts`, and read docs/REALTIME.md first.
- UI follows docs/DESIGN.md.

Where things are
- `shared/src/moderator.ts` instructions and tools of the AI moderator; `pacing.ts` when it may speak up.
- `web/src/participant/runner.ts` runs a session and owns the step order; `realtime.ts` is the voice connection.
- `web/src/researcher` editor and dashboard, `web/src/analytics` results and replay, `web/src/moderator` console for human moderators.
- `server/src/routes` API, `builds` and `apphost` build and host the tested app, `analytics` statistics.
- `openrealtime/` is a submodule. Change it in its own repository.
