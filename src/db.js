import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dbPath =
  process.env.DB_PATH || join(root, "data", "squardle_racing.sqlite3");
mkdirSync(dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA busy_timeout = 5000");

db.exec(`
CREATE TABLE IF NOT EXISTS puzzles (
  date TEXT PRIMARY KEY,
  grid TEXT NOT NULL,
  required TEXT NOT NULL,
  bonus TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'manual'
);
CREATE TABLE IF NOT EXISTS word_definitions (
  word TEXT PRIMARY KEY,
  definition TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  room_code TEXT NOT NULL REFERENCES rooms(code),
  nickname TEXT NOT NULL,
  acronym TEXT NOT NULL,
  token TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS races (
  id TEXT PRIMARY KEY,
  room_code TEXT NOT NULL REFERENCES rooms(code),
  puzzle_date TEXT NOT NULL REFERENCES puzzles(date),
  status TEXT NOT NULL DEFAULT 'lobby',
  starts_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS race_players (
  race_id TEXT NOT NULL REFERENCES races(id),
  player_id TEXT NOT NULL REFERENCES players(id),
  ready INTEGER NOT NULL DEFAULT 0,
  finished_at INTEGER,
  gave_up INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (race_id, player_id)
);
CREATE TABLE IF NOT EXISTS finds (
  race_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  word TEXT NOT NULL,
  found_at INTEGER NOT NULL,
  is_bonus INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (race_id, player_id, word)
);
CREATE TABLE IF NOT EXISTS invalid_attempts (
  race_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  word TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (race_id, player_id, word)
);
CREATE TABLE IF NOT EXISTS guess_events (
  id INTEGER PRIMARY KEY,
  race_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  word TEXT NOT NULL,
  path TEXT NOT NULL,
  result TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS guess_events_player ON guess_events(race_id, player_id, id);
CREATE TABLE IF NOT EXISTS king_history (
  room_code TEXT NOT NULL,
  player_id TEXT NOT NULL,
  race_id TEXT NOT NULL,
  won_at INTEGER NOT NULL,
  PRIMARY KEY (room_code, race_id)
);
`);

// Accuracy tracking: wrong guesses (only "not-in-list" hurts, like the
// original — too-short / already-found / bonus never count against you).
// Older DBs need the column added.
try {
  db.exec("ALTER TABLE race_players ADD COLUMN invalid_guesses INTEGER NOT NULL DEFAULT 0");
} catch {
  /* column already exists */
}

// Keep existing players' original clock when upgrading an older database.
for (const column of ['started_at', 'stopped_at']) {
  if (!db.prepare('PRAGMA table_info(race_players)').all().some(c => c.name === column))
    db.exec(`ALTER TABLE race_players ADD COLUMN ${column} INTEGER`);
}
db.exec(`UPDATE race_players SET started_at = (SELECT starts_at FROM races WHERE id = race_id)
  WHERE started_at IS NULL AND (SELECT status FROM races WHERE id = race_id) IN ('live','done')`);

export function acronymFor(nickname) {
  const parts = nickname.trim().split(/[\s._-]+/).filter(Boolean);
  const letters = parts.map((p) => p[0]).join("").toUpperCase();
  return (letters || nickname.trim()[0] || "?").slice(0, 3).toUpperCase();
}

// Preserve existing profiles and crown history when upgrading.
if (!db.prepare('PRAGMA table_info(players)').all().some(c => c.name === 'gender'))
  db.exec("ALTER TABLE players ADD COLUMN gender TEXT NOT NULL DEFAULT ''");

// Rebuild both parent tables atomically, preserving IDs and all child rows.
// Foreign keys must be disabled outside the transaction while replacing them.
if (!db.prepare('PRAGMA table_info(puzzles)').all().some(c => c.name === 'mode')) {
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE puzzles_modes (
        date TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'express' CHECK(mode IN ('express','regular')),
        grid TEXT NOT NULL,
        required TEXT NOT NULL,
        bonus TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL DEFAULT 'manual',
        PRIMARY KEY(date, mode)
      );
      INSERT INTO puzzles_modes SELECT date, 'express', grid, required, bonus, source FROM puzzles;
      CREATE TABLE races_modes (
        id TEXT PRIMARY KEY,
        room_code TEXT NOT NULL REFERENCES rooms(code),
        puzzle_date TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'express' CHECK(mode IN ('express','regular')),
        status TEXT NOT NULL DEFAULT 'lobby',
        starts_at INTEGER,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(puzzle_date, mode) REFERENCES puzzles(date, mode),
        UNIQUE(room_code, puzzle_date, mode)
      );
      INSERT INTO races_modes SELECT id, room_code, puzzle_date, 'express', status, starts_at, created_at FROM races;
      DROP TABLE races;
      DROP TABLE puzzles;
      ALTER TABLE puzzles_modes RENAME TO puzzles;
      ALTER TABLE races_modes RENAME TO races;
      COMMIT;`);
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'play_sessions'").get()) {
  // Past visibility cannot be reconstructed. Preserve accumulated legacy time
  // once, then measure only visible sessions from this upgrade onward.
  const upgradedAt = Date.now();
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE play_sessions (
      session_id TEXT NOT NULL,
      race_id TEXT NOT NULL,
      player_id TEXT NOT NULL,
      opened_at INTEGER NOT NULL,
      seen_at INTEGER NOT NULL,
      closed_at INTEGER,
      PRIMARY KEY(session_id, opened_at)
    );
    CREATE INDEX play_sessions_player ON play_sessions(race_id, player_id, opened_at);
  `);
  db.prepare(`INSERT INTO play_sessions
    SELECT 'legacy-' || rp.race_id || '-' || rp.player_id, rp.race_id, rp.player_id,
      rp.started_at, MIN(COALESCE(rp.finished_at, rp.stopped_at, ?), ?), MIN(COALESCE(rp.finished_at, rp.stopped_at, ?), ?)
    FROM race_players rp JOIN races r ON r.id = rp.race_id
    WHERE r.mode = 'regular' AND rp.started_at IS NOT NULL`).run(upgradedAt, upgradedAt, upgradedAt, upgradedAt);
  db.exec('COMMIT');
}
