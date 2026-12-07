// A separate interval per visible game session lets multiple tabs overlap
// without counting their shared time twice. A lease bounds abandoned sessions.
export const PLAY_LEASE_MS = 15000;

export function updatePlaySession(db, { raceId, playerId, sessionId, active }, time = Date.now()) {
  const last = db.prepare(`SELECT * FROM play_sessions WHERE session_id = ? ORDER BY opened_at DESC LIMIT 1`).get(sessionId);
  if (last && (last.race_id !== raceId || last.player_id !== playerId)) return false;
  // Closed sessions stay closed, even if an earlier heartbeat arrives late.
  if (last?.closed_at != null) return false;
  if (last && (!active || time <= last.seen_at + PLAY_LEASE_MS)) {
    db.prepare('UPDATE play_sessions SET seen_at = ?, closed_at = ? WHERE session_id = ? AND opened_at = ?')
      .run(Math.max(last.seen_at, time), active ? null : Math.min(time, last.seen_at + PLAY_LEASE_MS), sessionId, last.opened_at);
    return true;
  }
  if (last) {
    db.prepare('UPDATE play_sessions SET closed_at = ? WHERE session_id = ? AND opened_at = ?')
      .run(last.seen_at + PLAY_LEASE_MS, sessionId, last.opened_at);
  }
  db.prepare(`INSERT INTO play_sessions(session_id, race_id, player_id, opened_at, seen_at, closed_at) VALUES(?,?,?,?,?,?)`)
    .run(sessionId, raceId, playerId, time, time, active ? null : time);
  return true;
}

export function playTimeAt(db, raceId, playerId, time) {
  const sessions = db.prepare(`SELECT opened_at, seen_at, closed_at FROM play_sessions
    WHERE race_id = ? AND player_id = ? AND opened_at < ? ORDER BY opened_at`).all(raceId, playerId, time);
  let total = 0, previousEnd = -Infinity;
  for (const session of sessions) {
    const end = Math.min(time, session.closed_at ?? session.seen_at + PLAY_LEASE_MS);
    const start = Math.max(session.opened_at, previousEnd);
    total += Math.max(0, end - start);
    previousEnd = Math.max(previousEnd, end);
  }
  return total;
}

export function closePlaySessions(db, raceId, time, playerId = null) {
  // Freeze final times before a restart can truncate an open session to its
  // last heartbeat. Expired sessions can contribute only up to their lease.
  db.prepare(`UPDATE play_sessions SET closed_at = MIN(?, seen_at + ?)
    WHERE race_id = ? AND (? IS NULL OR player_id = ?) AND closed_at IS NULL`)
    .run(time, PLAY_LEASE_MS, raceId, playerId, playerId);
}
