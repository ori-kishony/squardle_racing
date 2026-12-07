import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PLAY_LEASE_MS, closePlaySessions, playTimeAt, updatePlaySession } from '../src/play-clock.js';

test('play clock accumulates visible intervals, merges tabs and excludes breaks', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE play_sessions(session_id TEXT, race_id TEXT, player_id TEXT,
    opened_at INTEGER, seen_at INTEGER, closed_at INTEGER, PRIMARY KEY(session_id, opened_at))`);
  const presence = (sessionId, active, time, playerId = 'me') =>
    updatePlaySession(db, { raceId: 'race', playerId, sessionId, active }, time);
  const elapsed = time => playTimeAt(db, 'race', 'me', time);
  try {
    assert.equal(elapsed(1000), 0); // Joining or viewing stats never starts a clock.
    presence('tab-one', true, 1000);
    presence('tab-two', true, 2000);
    presence('tab-one', false, 3000);
    presence('tab-two', false, 4000);
    assert.equal(elapsed(2500), 1500); // Historical word-find time.
    assert.equal(elapsed(8000), 3000); // Overlapping tabs count once.
    presence('return', true, 9000);
    presence('return', true, 10000);
    presence('return', false, 11000);
    assert.equal(elapsed(50000), 5000);
    assert.equal(presence('return', true, 12000), false); // Late request after closing.
    assert.equal(elapsed(50000), 5000);
    assert.equal(presence('tab-one', true, 12000, 'other'), false);
    presence('close-arrives-first', false, 12000);
    presence('close-arrives-first', true, 13000);
    assert.equal(elapsed(50000), 5000);
    presence('crashed', true, 20000);
    assert.equal(elapsed(100000), 5000 + PLAY_LEASE_MS);
    presence('crashed', true, 60000); // A lost connection cannot fill the gap.
    presence('crashed', false, 61000);
    assert.equal(elapsed(100000), 6000 + PLAY_LEASE_MS);
    presence('finish', true, 70000);
    closePlaySessions(db,'race',71000,'me');
    const finishedTime = elapsed(100000);
    // The server's restart cleanup cannot change a completed result.
    db.exec('UPDATE play_sessions SET closed_at = seen_at WHERE closed_at IS NULL');
    assert.equal(elapsed(100000),finishedTime);
    assert.equal(finishedTime,7000 + PLAY_LEASE_MS);
  } finally { db.close(); }
});
