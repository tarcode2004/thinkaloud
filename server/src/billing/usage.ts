// Metered usage: `voice_minutes` usage events for real (non-preview) sessions that used voice.
// Voice time runs from a realtime-token mint to the end of the session (or to the last activity, when
// the idle sweep records it), rounded up to whole minutes and capped. Normally that is one event per
// session. A session that mints a token again after its usage was recorded (a participant who comes
// back after a long break) opens a new segment, which is recorded as a further event:
// usage_events has UNIQUE(session_id, kind, segment), so recording a segment is idempotent.
import { newId } from '@thinkaloud/shared';
import { db, tx } from '../db.ts';
import { billingEnabled, billingSettings, voiceMinutes } from './config.ts';
import { getAccount, VOICE_MINUTES } from './account.ts';

export { voiceMinutes };

const MINUTE = 60_000;

/**
 * Called on every realtime-token mint. The first one starts the metered time. A mint after the
 * current segment's usage was recorded starts a new segment at `now` (the idle gap is not billed),
 * so voice used after the idle sweep is never free.
 */
export function markVoiceStarted(sessionId: string, now = Date.now()) {
  tx(() => {
    const recorded = db
      .prepare(
        `SELECT 1 FROM sessions s JOIN usage_events u ON u.session_id = s.id AND u.kind = ? AND u.segment = s.voice_segment
         WHERE s.id = ? AND s.voice_started_at IS NOT NULL`,
      )
      .get(VOICE_MINUTES, sessionId);
    if (recorded) db.prepare('UPDATE sessions SET voice_segment = voice_segment + 1, voice_started_at = ?, voice_last_seen_at = ? WHERE id = ?').run(now, now, sessionId);
    else db.prepare('UPDATE sessions SET voice_started_at = COALESCE(voice_started_at, ?), voice_last_seen_at = ? WHERE id = ?').run(now, now, sessionId);
  });
}

/**
 * Voice is running and not yet billed: the session has started voice and its current segment has no
 * usage row. A token mint in this state is a reconnect of a conversation in progress.
 */
export function voiceSegmentOpen(sessionId: string): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM sessions s WHERE s.id = ? AND s.voice_started_at IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.session_id = s.id AND u.kind = ? AND u.segment = s.voice_segment)`,
      )
      .get(sessionId, VOICE_MINUTES),
  );
}

/** Participant activity after voice started (server clock, so client clock skew can't shorten a session). */
export function touchVoice(sessionId: string, now = Date.now()) {
  db.prepare('UPDATE sessions SET voice_last_seen_at = ? WHERE id = ? AND voice_started_at IS NOT NULL').run(now, sessionId);
}

interface SessionUsageRow {
  id: string;
  preview: number;
  status: string;
  voice_started_at: number | null;
  voice_last_seen_at: number | null;
  voice_segment: number;
  ended_at: number | null;
  owner_id: string;
}

const sessionRow = (sessionId: string) =>
  db
    .prepare(
      `SELECT s.id, s.preview, s.status, s.voice_started_at, s.voice_last_seen_at, s.voice_segment, s.ended_at, st.owner_id
       FROM sessions s JOIN studies st ON st.id = s.study_id WHERE s.id = ?`,
    )
    .get(sessionId) as SessionUsageRow | undefined;

/**
 * Record the voice minutes of the session's current segment once. `end` defaults to the session's
 * ended_at (or now). Returns the minutes recorded, or null when nothing is billable (billing off,
 * preview, no voice, or this segment is already recorded).
 */
export function recordSessionUsage(sessionId: string, opts: { end?: number; now?: number } = {}): number | null {
  if (!billingEnabled()) return null;
  const s = sessionRow(sessionId);
  if (!s || s.preview || s.voice_started_at == null) return null;
  const now = opts.now ?? Date.now();
  const end = Math.min(opts.end ?? s.ended_at ?? now, now);
  const minutes = voiceMinutes(s.voice_started_at, end);
  const acc = getAccount(s.owner_id);
  // Trial minutes are free and never sent to Stripe; accounts without a customer can't be billed.
  const skipped = acc?.status === 'trialing' ? 'trial' : !acc?.stripe_customer_id ? 'no_customer' : null;
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO usage_events (id, user_id, session_id, kind, quantity, at, skipped, segment) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(newId('use'), s.owner_id, s.id, VOICE_MINUTES, minutes, end, skipped, s.voice_segment);
  return Number(r.changes) ? minutes : null;
}

/**
 * Bill sessions that used voice but never reported an end: participants who closed the tab,
 * lost their connection, or ended in a state the client couldn't report. Also catches ended
 * sessions whose usage wasn't recorded (e.g. billing was switched on mid-session).
 */
export function sweepUnbilledSessions(now = Date.now()): number {
  if (!billingEnabled()) return 0;
  const idleBefore = now - billingSettings().abandonAfterMinutes * MINUTE;
  const rows = db
    .prepare(
      `SELECT s.id, s.status, s.ended_at, s.voice_started_at, s.voice_last_seen_at FROM sessions s
       WHERE s.preview = 0 AND s.voice_started_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM usage_events u WHERE u.session_id = s.id AND u.kind = ? AND u.segment = s.voice_segment)
         AND (s.status IN ('completed', 'abandoned', 'withdrawn') OR COALESCE(s.voice_last_seen_at, s.voice_started_at) < ?)
       LIMIT 500`,
    )
    .all(VOICE_MINUTES, idleBefore) as { id: string; status: string; ended_at: number | null; voice_started_at: number; voice_last_seen_at: number | null }[];
  let n = 0;
  for (const r of rows) {
    const ended = r.status === 'completed' || r.status === 'abandoned' || r.status === 'withdrawn';
    const end = ended && r.ended_at ? r.ended_at : (r.voice_last_seen_at ?? r.voice_started_at);
    if (recordSessionUsage(r.id, { end, now }) != null) n++;
  }
  return n;
}
