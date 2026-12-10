// Human-moderated sessions: the live state each participant page reports, and the command queue from
// the moderator console to that page. The state is kept in memory (it is re-sent every 1.5 s); the
// commands are stored, so one sent while the page is reloading or offline is still delivered.
import type { ModeratedLiveState, ModeratorCommand } from '@thinkaloud/shared';
import { db, json } from '../db.ts';

const live = new Map<string, { state: ModeratedLiveState; at: number }>();

/** A page counts as connected while its last sync is younger than this. */
export const LIVE_MS = 10_000;

export function setLiveState(sessionId: string, state: ModeratedLiveState, now = Date.now()) {
  live.set(sessionId, { state, at: now });
  if (live.size > 2000) for (const [k, v] of live) if (now - v.at > 6 * 60 * 60_000) live.delete(k);
}

export function liveState(sessionId: string): { state: ModeratedLiveState; at: number } | null {
  return live.get(sessionId) ?? null;
}

export function queueCommand(sessionId: string, command: ModeratorCommand, now = Date.now()): number {
  const r = db.prepare('INSERT INTO session_commands (session_id, command, created_at) VALUES (?, ?, ?)').run(sessionId, json.str(command), now);
  return Number(r.lastInsertRowid);
}

/**
 * Commands the page has not carried out yet. `ack`: the highest command id it has carried out — those are
 * marked delivered; everything after it that is still undelivered is returned (again, if need be).
 */
export function takeCommands(sessionId: string, ack: number, now = Date.now()): { id: number; command: ModeratorCommand }[] {
  if (ack > 0) db.prepare('UPDATE session_commands SET delivered_at = ? WHERE session_id = ? AND id <= ? AND delivered_at IS NULL').run(now, sessionId, ack);
  const rows = db.prepare('SELECT id, command FROM session_commands WHERE session_id = ? AND delivered_at IS NULL AND id > ? ORDER BY id LIMIT 50').all(sessionId, ack) as { id: number; command: string }[];
  return rows.flatMap((r) => {
    const command = json.parse<ModeratorCommand | null>(r.command, null);
    return command ? [{ id: Number(r.id), command }] : [];
  });
}

export function pendingCommands(sessionId: string): number {
  return Number((db.prepare('SELECT COUNT(*) AS n FROM session_commands WHERE session_id = ? AND delivered_at IS NULL').get(sessionId) as { n: number }).n);
}
