import express from "express";
import { puzzleMode, minimumWordLength } from "./modes.js";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { db, acronymFor } from "./db.js";
import { closePlaySessions, playTimeAt, updatePlaySession } from './play-clock.js';
import { cachedDefinition } from "./definitions.js";
import { validateWord, gridHintCounts, hintThresholds, accuracyFor } from "./words.js";
import {
  getPuzzle,
  ensurePuzzleFor,
  currentPuzzleDate,
  refreshOfficialPuzzles,
  savePuzzle,
} from "./ingest.js";

import { puzzleEndsAt, nextPuzzleRefreshAt } from "./calendar.js";

const COUNTDOWN_MS = 5000;
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "64kb" }));
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try { req.mode = puzzleMode(req.body?.mode ?? req.query.mode); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  next();
});

// Health check for Render/Fly/Railway (no DB write, just readability).
app.get("/healthz", (req, res) => {
  try {
    db.prepare("SELECT 1 AS ok").get();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------- helpers ----------
const now = () => Date.now();
const getRace = (id) => db.prepare("SELECT * FROM races WHERE id = ?").get(id);
const racePlayers = (raceId) =>
  db
    .prepare(
      `SELECT p.id, p.nickname, p.acronym, p.gender, rp.ready, rp.finished_at AS finishedAt, rp.gave_up AS gaveUp, rp.started_at AS startedAt, rp.stopped_at AS stoppedAt,
        COALESCE(rp.invalid_guesses, 0) AS invalidGuesses
       FROM race_players rp JOIN players p ON p.id = rp.player_id WHERE rp.race_id = ?`
    )
    .all(raceId);
function playerTallies(raceId, playerId) {
  const rows = db
    .prepare("SELECT is_bonus AS isBonus FROM finds WHERE race_id = ? AND player_id = ?")
    .all(raceId, playerId);
  let count = 0, bonus = 0;
  for (const r of rows) {
    if (r.isBonus) bonus++;
    else count++;
  }
  return { count, bonus, total: rows.length };
}
const lastFindAt = (raceId, playerId) =>
  db
    .prepare("SELECT MAX(found_at) AS t FROM finds WHERE race_id = ? AND player_id = ?")
    .get(raceId, playerId).t ?? 0;

function elapsedAt(race, player, time) {
  if (!player || player.startedAt == null) return 0;
  const stop = time ?? (player.finishedAt || player.stoppedAt || Math.min(now(), puzzleEndsAt(race.puzzle_date)));
  return race.mode === 'regular'
    ? playTimeAt(db, race.id, player.id, Math.min(stop, player.finishedAt || player.stoppedAt || Infinity, puzzleEndsAt(race.puzzle_date)))
    : Math.max(0, stop - player.startedAt);
}

function rankOrder(race) {
  const players = racePlayers(race.id);
  const stats = players.map((p) => {
    const { count, bonus } = playerTallies(race.id, p.id);
    return {
      ...p,
      count,
      bonus,
      accuracy: accuracyFor(count, p.invalidGuesses),
      lastAt: lastFindAt(race.id, p.id),
    };
  });
  const finished = stats
    .filter((p) => p.finishedAt)
    .sort((a, b) => elapsedAt(race, a) - elapsedAt(race, b) || a.finishedAt - b.finishedAt);
  const unfinished = stats
    .filter((p) => !p.finishedAt)
    .sort((a, b) => b.count - a.count || a.lastAt - b.lastAt);
  return [...finished, ...unfinished];
}

// Shared by polling and sockets: live rankings never reveal word counts.
function liveRank(race) {
  return rankOrder(race).map(p => ({
    playerId: p.id, acronym: p.acronym, nickname: p.nickname,
    finished: !!p.finishedAt, gaveUp: p.gaveUp === 1,
  }));
}

/** State machine. Returns true if status changed. */
function tickRace(race) {
  const t = now();
  const endsAt = puzzleEndsAt(race.puzzle_date);
  if (t >= endsAt) {
    closePlaySessions(db, race.id, endsAt);
    db.prepare("UPDATE race_players SET stopped_at = ? WHERE race_id = ? AND finished_at IS NULL AND stopped_at IS NULL")
      .run(endsAt, race.id);
    if (race.status !== 'done') {
      db.prepare("UPDATE races SET status = 'done' WHERE id = ?").run(race.id);
      return true;
    }
    return false;
  }
  if (race.status === "countdown" && race.starts_at && t >= race.starts_at) {
    db.prepare("UPDATE race_players SET started_at = ? WHERE race_id = ? AND started_at IS NULL").run(race.starts_at, race.id);
    db.prepare("UPDATE races SET status = 'live' WHERE id = ?").run(race.id);
    return true;
  }
  if (race.status === "countdown" || race.status === "lobby") {
    const players = racePlayers(race.id);
    const allReady =
      players.length >= 2 && players.every((p) => p.ready === 1);
    if (race.status === "countdown" && !allReady) {
      db.prepare("UPDATE races SET status = 'lobby', starts_at = NULL WHERE id = ?")
        .run(race.id);
      return true;
    }
  }
  if (race.status === "live" || race.status === "countdown") {
    const players = racePlayers(race.id);
    if (players.length > 0 && players.every((p) => p.finishedAt || p.gaveUp)) {
      db.prepare("UPDATE races SET status = 'done' WHERE id = ?").run(race.id);
      return true;
    }
  }
  return false;
}

function tickAndBroadcast(raceId) {
  // Always broadcast: joins/ready-toggles often change nothing about status,
  // but every client (esp. the first joiner) must still refresh.
  const race = getRace(raceId);
  if (!race) return;
  tickRace(race);
  broadcast(raceId);
}

// ---------- probabilities: one race per room per day ----------
function getOrCreateRace(roomCode, date, mode) {
  ensurePuzzleFor(date, mode);
  let race = db
    .prepare("SELECT * FROM races WHERE room_code = ? AND puzzle_date = ? AND mode = ?")
    .get(roomCode, date, mode);
  if (!race) {
    race = {
      id: randomUUID(),
      room_code: roomCode,
      puzzle_date: date,
      mode,
      status: mode === "regular" ? "live" : "lobby",
      starts_at: mode === "regular" ? now() : null,
      created_at: now(),
    };
    db.prepare(
      "INSERT INTO races (id, room_code, puzzle_date, status, starts_at, created_at, mode) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(race.id, race.room_code, race.puzzle_date, race.status, race.starts_at, race.created_at, mode);
  }
  return getRace(race.id);
}

// Refresh at rollover and HH:00:20. Missing-board retries are throttled so
// publisher outages do not cause a fetch for every client sync.
const PUZZLE_RETRY_MS = 30000;
let lastPuzzleRetry = -Infinity;
let puzzleRefresh;
function refreshCurrentPuzzle(force = false) {
  if (puzzleRefresh) return puzzleRefresh;
  if (!force && now() - lastPuzzleRetry < PUZZLE_RETRY_MS) return Promise.resolve();
  lastPuzzleRetry = now();
  puzzleRefresh = refreshOfficialPuzzles()
    .catch(err => console.warn('daily puzzle refresh failed:', err.message))
    .finally(() => { puzzleRefresh = null; });
  return puzzleRefresh;
}
function schedulePuzzleRefresh() {
  setTimeout(() => {
    schedulePuzzleRefresh();
    void refreshCurrentPuzzle(true);
  }, nextPuzzleRefreshAt() - now());
}
app.use(['/api/today', '/api/rooms/join', /^\/api\/races\/[^/]+$/], async (req, res, next) => {
  if (!process.env.NO_FETCH) {
    const raceId = new URL(req.originalUrl, 'http://localhost').pathname.match(/^\/api\/races\/([^/]+)$/)?.[1];
    const mode = raceId ? getRace(raceId)?.mode || req.mode : req.mode;
    const puzzle = getPuzzle(currentPuzzleDate(mode), mode);
    const overdue = now() >= nextPuzzleRefreshAt(lastPuzzleRetry);
    if (overdue || !puzzle || puzzle.source === 'seed-sample')
      await refreshCurrentPuzzle(overdue);
    const fresh = getPuzzle(currentPuzzleDate(mode), mode);
    if (!fresh || fresh.source === 'seed-sample')
      return res.status(503).json({ error: 'Today’s official puzzle is still loading. Please retry shortly.' });
  }
  next();
});

// ---------- API ----------
app.get("/api/today", (req, res) => {
  const mode = req.mode;
  const date = currentPuzzleDate(mode);
  const p = ensurePuzzleFor(date, mode);
  res.json({ date, mode, requiredCount: p.required.length, bonusCount: p.bonus.length, source: p.source });
});

app.post("/api/rooms/join", (req, res) => {
  const roomCode = String(req.body?.roomCode || "KINGS").trim().toUpperCase().slice(0, 12) || "KINGS";
  const nickname = String(req.body?.nickname || "").trim().slice(0, 24);
  const gender = req.body?.gender;
  if (gender !== undefined && !['', 'male', 'female', 'nonbinary'].includes(gender))
    return res.status(400).json({ error: "invalid gender" });
  if (!nickname) return res.status(400).json({ error: "nickname required" });
  db.prepare("INSERT INTO rooms (code, name, created_at) VALUES (?, ?, ?) ON CONFLICT(code) DO NOTHING")
    .run(roomCode, roomCode, now());
  // Reuse player by nickname in room, else create.
  let player = db.prepare("SELECT * FROM players WHERE room_code = ? AND nickname = ?").get(roomCode, nickname);
  if (!player) {
    player = { id: randomUUID(), room_code: roomCode, nickname, acronym: acronymFor(nickname), token: randomUUID(), created_at: now() };
    db.prepare("INSERT INTO players (id, room_code, nickname, acronym, token, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(player.id, player.room_code, player.nickname, player.acronym, player.token, player.created_at);
  }
  if (gender !== undefined) {
    db.prepare('UPDATE players SET gender = ? WHERE id = ?').run(gender, player.id);
    player.gender = gender;
  }
  const mode = req.mode;
  const date = currentPuzzleDate(mode);
  const race = getOrCreateRace(roomCode, date, mode);
  tickRace(race);
  const current = getRace(race.id);
  const startedAt = ['live', 'done'].includes(current.status) ? now() : null;
  const inserted = db.prepare("INSERT INTO race_players (race_id, player_id, ready, started_at) VALUES (?, ?, 0, ?) ON CONFLICT DO NOTHING")
    .run(race.id, player.id, startedAt);
  if (inserted.changes && current.status === 'done' && now() < puzzleEndsAt(date))
    db.prepare("UPDATE races SET status = 'live' WHERE id = ?").run(race.id);
  tickAndBroadcast(race.id);
  res.json({ roomCode, playerId: player.id, token: player.token, gender: player.gender || "", raceId: race.id, date, mode });
});

function raceView(raceId, playerId) {
  let race = getRace(raceId);
  if (!race) return null;
  tickRace(race);
  race = getRace(raceId);
  const puzzle = getPuzzle(race.puzzle_date, race.mode);
  const players = racePlayers(raceId);
  const me = players.find((p) => p.id === playerId);
  const myWords = playerId
    ? db.prepare("SELECT word, found_at AS foundAt, is_bonus AS isBonus FROM finds WHERE race_id = ? AND player_id = ? ORDER BY found_at").all(raceId, playerId)
    : [];
  const meFinished = !!me?.finishedAt || me?.gaveUp === 1;
  const reveal = race.status === "done" || meFinished;
  // Grid stays secret until GO (or for finished viewers).
  const grid = race.status === "live" || reveal ? puzzle.grid : null;
  const reqUpper = puzzle.required.map((w) => String(w).toUpperCase());
  const reqSet = new Set(reqUpper);
  const foundWords = myWords.map((w) => w.word);
  const foundSet = new Set(foundWords);
  const bonusSet = new Set((puzzle.bonus || []).map((w) => String(w).toUpperCase()));
  const myBonus = foundWords.filter((w) => bonusSet.has(w) && !reqSet.has(w));
  const requiredFound = foundWords.filter((w) => reqSet.has(w)).length;
  const myBonusCount = myWords.filter((w) => w.isBonus).length;
  const invalidGuesses = me ? (me.invalidGuesses || 0) : 0;
  const myAccuracy = accuracyFor(requiredFound, invalidGuesses);
  // Missing-by-length (counts only, never the words — no spoiler while live).
  const totalsByLen = new Map();
  for (const w of reqUpper) {
    totalsByLen.set(w.length, (totalsByLen.get(w.length) || 0) + 1);
  }
  const foundByLen = new Map();
  for (const w of foundSet) {
    if (!reqSet.has(w)) continue;
    foundByLen.set(w.length, (foundByLen.get(w.length) || 0) + 1);
  }
  const lengthBreakdown = [...totalsByLen.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([len, total]) => ({ len, total, found: foundByLen.get(len) || 0 }));
  // Progressive hints + fade, computed only when the grid is visible.
  // Counts cover REQUIRED words only (bonus excluded, like the original perks)
  // so no missing-word info leaks beyond per-cell totals.
  let hints = null;
  let faded = null;
  if (grid) {
    const { wordStarts, wordUses } = gridHintCounts(puzzle.grid, reqUpper);
    const { startAt, useAt } = hintThresholds(reqUpper.length);
    const startUnlocked = requiredFound >= startAt;
    const useUnlocked = requiredFound >= useAt;
    // Counts cover only words you have NOT found yet, so they tick down
    // as you play (like the original). Bonus words never counted.
    const startCounts = Array(puzzle.grid.length).fill(0);
    const useCounts = Array(puzzle.grid.length).fill(0);
    for (let k = 0; k < reqUpper.length; k++) {
      if (foundSet.has(reqUpper[k])) continue;
      for (const c of wordStarts[k]) startCounts[c]++;
      for (const c of wordUses[k]) useCounts[c]++;
    }
    hints = {
      startAt,
      useAt,
      startUnlocked,
      useUnlocked,
      // Counts released only once unlocked (progressive, like the original).
      startCounts: startUnlocked ? startCounts : null,
      useCounts: useUnlocked ? useCounts : null,
    };
    // A square fades once YOU found every required word using it (original rule).
    faded = Array(puzzle.grid.length).fill(false);
    for (let i = 0; i < puzzle.grid.length; i++) {
      let uses = 0, found = 0;
      for (let k = 0; k < reqUpper.length; k++) {
        if (wordUses[k].has(i)) {
          uses++;
          if (foundSet.has(reqUpper[k])) found++;
        }
      }
      faded[i] = uses > 0 && found === uses;
    }
  }
  return {
    race: { id: race.id, roomCode: race.room_code, date: race.puzzle_date, mode: race.mode, currentDate: currentPuzzleDate(race.mode), status: race.status, startsAt: race.starts_at, endsAt: puzzleEndsAt(race.puzzle_date), expired: now() >= puzzleEndsAt(race.puzzle_date), serverNow: now() },
    order: liveRank(race),
    players: players.map((p) => ({
      playerId: p.id, nickname: p.nickname, acronym: p.acronym, gender: p.gender,
      ready: p.ready === 1, finished: !!p.finishedAt, gaveUp: p.gaveUp === 1,
    })),
    grid,
    requiredCount: puzzle.required.length,
    bonusCount: puzzle.bonus.length,
    myWords: foundWords,
    myWordsOrdered: myWords.map((w) => ({ word: w.word, foundAt: w.foundAt, isBonus: !!w.isBonus })),
    myBonus,
    myBonusCount,
    requiredFound,
    lengthBreakdown,
    myAccuracy,
    invalidGuesses,
    hints,
    faded,
    myStartedAt: me?.startedAt ?? null,
    myElapsedMs: elapsedAt(race, me),
    myFinished: meFinished,
    myReady: me?.ready === 1,
  };
}

app.get("/api/races/:id", (req, res) => {
  const v = raceView(req.params.id, String(req.query.playerId || ""));
  if (!v) return res.status(404).json({ error: "race not found" });
  res.json(v);
});

app.post('/api/races/:id/presence', (req, res) => {
  const race = getRace(req.params.id);
  if (!race) return res.status(404).json({ error: 'race not found' });
  const { playerId, token, sessionId, active } = req.body || {};
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(sessionId) || typeof active !== 'boolean')
    return res.status(400).json({ error: 'invalid play session' });
  const player = db.prepare(`SELECT p.token FROM players p JOIN race_players rp ON rp.player_id = p.id
    WHERE rp.race_id = ? AND p.id = ?`).get(race.id, playerId);
  if (!player || !token || player.token !== token) return res.status(403).json({ error: 'invalid player token' });
  tickRace(race);
  const me = racePlayers(race.id).find(p => p.id === playerId);
  let accepted = true;
  if (race.mode === 'regular' && now() < puzzleEndsAt(race.puzzle_date) && !me.finishedAt && !me.gaveUp)
    accepted = updatePlaySession(db, { raceId: race.id, playerId, sessionId, active });
  res.json({ ok: true, sessionClosed: !accepted });
});

// Watching reveals another player's words, so require a completed participant
// and their private profile token, even though ordinary rank updates are public.
function spectatorAllowed(raceId, playerId, token, targetId) {
  if (typeof playerId !== 'string' || typeof targetId !== 'string' || typeof token !== 'string') return false;
  const viewer = db.prepare(`SELECT rp.finished_at, rp.gave_up, p.token FROM race_players rp
    JOIN players p ON p.id = rp.player_id WHERE rp.race_id = ? AND rp.player_id = ?`).get(raceId, playerId);
  return !!(viewer && token && viewer.token === token && (viewer.finished_at || viewer.gave_up) &&
    targetId !== playerId && db.prepare('SELECT 1 FROM race_players WHERE race_id = ? AND player_id = ?').get(raceId, targetId));
}

app.get('/api/races/:id/spectate', (req, res) => {
  const { playerId, targetId, after } = req.query;
  if (!spectatorAllowed(req.params.id, playerId, req.get('Authorization')?.replace(/^Bearer /, ''), targetId))
    return res.status(403).json({ error: 'Finish or give up before watching another player in this race.' });
  const view = raceView(req.params.id, targetId);
  const cursor = Number(after);
  const rows = after === undefined
    ? db.prepare('SELECT * FROM guess_events WHERE race_id = ? AND player_id = ? ORDER BY id DESC LIMIT 1').all(req.params.id, targetId)
    : db.prepare('SELECT * FROM guess_events WHERE race_id = ? AND player_id = ? AND id > ? ORDER BY id LIMIT 100').all(req.params.id, targetId, Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0);
  res.json({ view, attempts: rows.map(row => ({ id: row.id, word: row.word, path: JSON.parse(row.path), result: JSON.parse(row.result) })) });
});

function recordGuess(race, playerId, word, submittedPath, result) {
  const grid = getPuzzle(race.puzzle_date, race.mode).grid;
  const normalized = String(word || '').trim().toUpperCase();
  const size = Math.sqrt(grid.length);
  // Preserve the actual swipe, including alternate paths and rejected words.
  const validPath = Array.isArray(submittedPath) && submittedPath.length > 0 && submittedPath.length <= grid.length &&
    new Set(submittedPath).size === submittedPath.length && submittedPath.every((cell, i) =>
      Number.isInteger(cell) && cell >= 0 && cell < grid.length && grid[cell] && (!i ||
        Math.max(Math.abs(Math.floor(cell / size) - Math.floor(submittedPath[i - 1] / size)),
          Math.abs(cell % size - submittedPath[i - 1] % size)) === 1)) &&
    submittedPath.map(i => grid[i]).join('').toUpperCase() === normalized;
  const path = validPath ? submittedPath : result.path || [];
  db.prepare('INSERT INTO guess_events(race_id, player_id, word, path, result) VALUES (?, ?, ?, ?, ?)')
    .run(race.id, playerId, normalized, JSON.stringify(path), JSON.stringify(result));
  for (const ws of socketsByRace.get(race.id) || []) {
    const sub = ws.spectator;
    if (sub?.targetId === playerId && spectatorAllowed(race.id, sub.playerId, sub.token, sub.targetId)) {
      try { ws.send(JSON.stringify({ type: 'spectate-update' })); } catch { /* polling catches up */ }
    }
  }
}

app.post('/api/races/:id/remove', (req, res) => {
  let race = getRace(req.params.id);
  if (!race) return res.status(404).json({ error: 'race not found' });
  tickRace(race);
  race = getRace(race.id);
  if (race.mode !== 'express' || race.status !== 'lobby')
    return res.status(409).json({ error: 'Players can only be removed from an Express lobby.' });
  const { playerId, token, targetId } = req.body || {};
  if (typeof playerId !== 'string' || typeof token !== 'string' || typeof targetId !== 'string')
    return res.status(400).json({ error: 'playerId, token and targetId required' });
  const member = db.prepare(`SELECT p.token FROM players p JOIN race_players rp ON rp.player_id = p.id
    WHERE rp.race_id = ? AND p.id = ?`).get(race.id, playerId);
  if (!member || !token || member.token !== token)
    return res.status(403).json({ error: 'invalid player token' });
  if (targetId === playerId) return res.status(409).json({ error: 'Choose another player to remove.' });
  const target = db.prepare('SELECT ready FROM race_players WHERE race_id = ? AND player_id = ?').get(race.id, targetId);
  if (!target) return res.status(404).json({ error: 'player not in race' });
  if (target.ready) return res.status(409).json({ error: 'Only players who are not ready can be removed.' });
  db.prepare('DELETE FROM race_players WHERE race_id = ? AND player_id = ?').run(race.id, targetId);
  tickAndBroadcast(race.id);
  res.json({ ok: true });
});

app.post("/api/races/:id/ready", (req, res) => {
  let race = getRace(req.params.id);
  if (!race) return res.status(404).json({ error: "race not found" });
  if (race.mode === "regular") return res.status(409).json({ error: "Regular opens immediately; no ready or countdown step." });
  tickRace(race);
  race = getRace(race.id);
  if (race.status === "live" || race.status === "done")
    return res.status(409).json({ error: "race already started" });
  const { playerId, ready } = req.body || {};
  const row = db.prepare("SELECT * FROM race_players WHERE race_id = ? AND player_id = ?").get(race.id, playerId);
  if (!row) return res.status(404).json({ error: "player not in race" });
  db.prepare("UPDATE race_players SET ready = ? WHERE race_id = ? AND player_id = ?")
    .run(ready ? 1 : 0, race.id, playerId);
  tickAndBroadcast(race.id);
  res.json(raceView(race.id, playerId));
});

app.post("/api/races/:id/start", (req, res) => {
  let race = getRace(req.params.id);
  if (!race) return res.status(404).json({ error: "race not found" });
  if (race.mode === "regular") return res.status(409).json({ error: "Regular opens immediately; no ready or countdown step." });
  tickRace(race);
  race = getRace(race.id);
  if (race.status !== "lobby")
    return res.status(409).json({ error: "race has already started" });
  const { playerId } = req.body || {};
  const player = db.prepare("SELECT 1 FROM race_players WHERE race_id = ? AND player_id = ?")
    .get(race.id, playerId);
  if (!player) return res.status(404).json({ error: "player not in race" });
  const players = racePlayers(race.id);
  const allReady = players.length >= 2 && players.every((p) => p.ready === 1);
  if (!allReady) return res.status(409).json({ error: "everyone must be ready" });
  db.prepare("UPDATE races SET status = 'countdown', starts_at = ? WHERE id = ? AND status = 'lobby'")
    .run(now() + COUNTDOWN_MS, race.id);
  tickAndBroadcast(race.id);
  res.json(raceView(race.id, playerId));
});

app.post("/api/races/:id/words", (req, res) => {
  let race = getRace(req.params.id);
  if (!race) return res.status(404).json({ error: "race not found" });
  tickRace(race);
  race = getRace(req.params.id);
  if (race.status !== "live") return res.status(409).json({ error: "race not live" });
  const { playerId, word } = req.body || {};
  const rp = db.prepare("SELECT * FROM race_players WHERE race_id = ? AND player_id = ?").get(race.id, playerId);
  if (!rp) return res.status(404).json({ error: "player not in race" });
  if (rp.finished_at || rp.gave_up) return res.status(409).json({ error: "already finished" });
  const puzzle = getPuzzle(race.puzzle_date, race.mode);
  const already = new Set(
    db.prepare("SELECT word FROM finds WHERE race_id = ? AND player_id = ?").all(race.id, playerId).map((r) => r.word)
  );
  const v = validateWord({ grid: puzzle.grid, required: puzzle.required, bonus: puzzle.bonus, word, alreadyFound: already, minLength: minimumWordLength(race.mode) });
  if (!v.ok) {
    // Only "not-in-list" hurts accuracy (original rule: too-short /
    // already-found / bonus never count against you).
    if (v.reason === "not-in-list") {
      db.prepare(`INSERT INTO invalid_attempts (race_id, player_id, word) VALUES (?, ?, ?)
        ON CONFLICT(race_id, player_id, word) DO UPDATE SET attempts = attempts + 1`)
        .run(race.id, playerId, String(word).trim().toUpperCase());
      db.prepare("UPDATE race_players SET invalid_guesses = COALESCE(invalid_guesses, 0) + 1 WHERE race_id = ? AND player_id = ?")
        .run(race.id, playerId);
    }
    const rp2 = db.prepare("SELECT invalid_guesses AS inv FROM race_players WHERE race_id = ? AND player_id = ?").get(race.id, playerId);
    const reqSet2 = new Set(puzzle.required.map((w) => w.toUpperCase()));
    const mine2 = db.prepare("SELECT word FROM finds WHERE race_id = ? AND player_id = ?").all(race.id, playerId).map((r) => r.word);
    const done2 = mine2.filter((w) => reqSet2.has(w)).length;
    const result = { ok: false, reason: v.reason, accuracy: accuracyFor(done2, rp2?.inv || 0) };
    recordGuess(race, playerId, word, req.body.path, result);
    return res.json(result);
  }
  const t = now();
  const firstInRoom = !db.prepare("SELECT 1 FROM finds WHERE race_id = ? AND word = ? LIMIT 1")
    .get(race.id, v.word);
  db.prepare("INSERT INTO finds (race_id, player_id, word, found_at, is_bonus) VALUES (?, ?, ?, ?, ?)")
    .run(race.id, playerId, v.word, t, v.isBonus ? 1 : 0);
  // Finish = 100% of REQUIRED words (bonus excluded).
  const reqSet = new Set(puzzle.required.map((w) => w.toUpperCase()));
  const mine = db.prepare("SELECT word FROM finds WHERE race_id = ? AND player_id = ?").all(race.id, playerId).map((r) => r.word);
  const doneCount = mine.filter((w) => reqSet.has(w)).length;
  let finished = false;
  if (doneCount >= reqSet.size) {
    closePlaySessions(db, race.id, t, playerId);
    db.prepare("UPDATE race_players SET finished_at = ? WHERE race_id = ? AND player_id = ?").run(t, race.id, playerId);
    finished = true;
    const winner = rankOrder(race).find(p => p.finishedAt);
    db.prepare(`INSERT INTO king_history (room_code, player_id, race_id, won_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(room_code, race_id) DO UPDATE SET player_id = excluded.player_id, won_at = excluded.won_at`)
      .run(race.room_code, winner.id, race.id, winner.finishedAt);
  }
  tickAndBroadcast(race.id);
  const invRow = db.prepare("SELECT invalid_guesses AS inv FROM race_players WHERE race_id = ? AND player_id = ?").get(race.id, playerId);
  const bonusN = db.prepare("SELECT COUNT(*) AS n FROM finds WHERE race_id = ? AND player_id = ? AND is_bonus = 1").get(race.id, playerId).n;
  const result = { ok: true, word: v.word, isBonus: v.isBonus, firstInRoom, path: v.path, finished, requiredFound: doneCount, requiredTotal: reqSet.size, bonusFound: bonusN, accuracy: accuracyFor(doneCount, invRow?.inv || 0) };
  recordGuess(race, playerId, word, req.body.path, result);
  res.json(result);
});

app.post("/api/races/:id/giveup", (req, res) => {
  const race = getRace(req.params.id);
  if (!race) return res.status(404).json({ error: "race not found" });
  const { playerId } = req.body || {};
  if (typeof playerId === 'string') closePlaySessions(db, race.id, now(), playerId);
  db.prepare("UPDATE race_players SET gave_up = 1, stopped_at = COALESCE(stopped_at, ?) WHERE race_id = ? AND player_id = ?").run(now(), race.id, playerId);
  tickAndBroadcast(race.id);
  res.json(raceView(race.id, playerId));
});

// Live ranking: acronym order ONLY while live (no counts) — per spec.
app.get("/api/races/:id/rank", (req, res) => {
  let race = getRace(req.params.id);
  if (!race) return res.status(404).json({ error: "race not found" });
  tickRace(race);
  race = getRace(req.params.id);
  const order = rankOrder(race);
  const playerId = String(req.query.playerId || "");
  const me = racePlayers(race.id).find((p) => p.id === playerId);
  const reveal = race.status === "done" || !!me?.finishedAt || me?.gaveUp === 1;
  res.json({
    mode: race.mode,
    status: race.status,
    order: order.map((p) => ({
      playerId: p.id, acronym: p.acronym, nickname: p.nickname,
      finished: !!p.finishedAt, gaveUp: p.gaveUp === 1,
      ...(reveal ? { count: p.count, bonus: p.bonus, accuracy: p.accuracy } : {}),
    })),
  });
});

app.get("/api/races/:id/results", (req, res) => {
  let race = getRace(req.params.id);
  if (!race) return res.status(404).json({ error: "race not found" });
  tickRace(race);
  race = getRace(req.params.id);
  const playerId = String(req.query.playerId || "");
  const me = racePlayers(race.id).find((p) => p.id === playerId);
  if (race.status !== "done" && !me?.finishedAt && !me?.gaveUp)
    return res.status(403).json({ error: "results unlock when you finish or the race ends" });
  const puzzle = getPuzzle(race.puzzle_date, race.mode);
  const order = rankOrder(race);
  const winsByPlayer = new Map(db.prepare(
    "SELECT k.player_id AS playerId, COUNT(*) AS wins FROM king_history k JOIN races r ON r.id = k.race_id WHERE k.room_code = ? AND r.mode = ? GROUP BY k.player_id"
  ).all(race.room_code, race.mode).map((row) => [row.playerId, row.wins]));
  // Both difficulty metrics use elapsed time across every racer.
  // Players who have not found a word yet contribute their elapsed race time.
  const players = racePlayers(race.id);
  const playersById = new Map(players.map((p) => [p.id, p]));
  const snapshotMs = now();
  const wordStats = puzzle.required.map((word) => {
    const rows = db.prepare("SELECT player_id AS pid, found_at AS t FROM finds WHERE race_id = ? AND word = ? ORDER BY found_at").all(race.id, word);
    const foundTimes = new Map(rows.map((r) => [r.pid, elapsedAt(race, playersById.get(r.pid), r.t)]));
    const playerCount = players.length || 1;
    const elapsedTimes = players.map((p) => {
      if (foundTimes.has(p.id)) return foundTimes.get(p.id);
      return elapsedAt(race, p, p.finishedAt || p.stoppedAt || Math.min(snapshotMs, puzzleEndsAt(race.puzzle_date)));
    }).sort((a, b) => a - b);
    const totalMs = elapsedTimes.reduce((sum, time) => sum + time, 0);
    const middle = Math.floor(elapsedTimes.length / 2);
    const medianMs = elapsedTimes.length === 0 ? 0 : elapsedTimes.length % 2
      ? elapsedTimes[middle]
      : (elapsedTimes[middle - 1] + elapsedTimes[middle]) / 2;
    return {
      word,
      foundBy: rows.length,
      totalPlayers: playerCount,
      avgMs: Math.round(totalMs / playerCount),
      medianMs: Math.round(medianMs),
      firstBy: rows[0] ? playersById.get(rows[0].pid)?.nickname : null,
    };
  }).sort((a, b) => b.avgMs - a.avgMs);
  const popularBonus = db.prepare(`
    SELECT word, COUNT(DISTINCT player_id) AS foundBy
    FROM finds WHERE race_id = ? AND is_bonus = 1
    GROUP BY word ORDER BY foundBy DESC, word ASC LIMIT 3
  `).all(race.id).map((row) => ({ ...row, totalPlayers: players.length }));
  const popularNonWords = db.prepare(`
    SELECT word, SUM(attempts) AS attempts, COUNT(DISTINCT player_id) AS triedBy
    FROM invalid_attempts WHERE race_id = ?
    GROUP BY word ORDER BY attempts DESC, word ASC LIMIT 3
  `).all(race.id).map(row => ({ ...row, totalPlayers: players.length }));
  // Lead-change timeline from find events.
  const events = db.prepare("SELECT player_id AS pid, found_at AS t FROM finds WHERE race_id = ? AND is_bonus = 0 ORDER BY found_at").all(race.id).map(e => ({ ...e, t: elapsedAt(race, playersById.get(e.pid), e.t) })).sort((a, b) => a.t - b.t);
  const counts = new Map();
  const timeline = [];
  let leader = null;
  for (const e of events) {
    counts.set(e.pid, (counts.get(e.pid) || 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    if (top !== leader) {
      leader = top;
      timeline.push({ atMs: e.t, leader: racePlayers(race.id).find((p) => p.id === leader)?.acronym });
    }
  }
  res.json({
    mode: race.mode,
    status: race.status,
    standings: order.map((p, i) => ({
      rank: i + 1, playerId: p.id, nickname: p.nickname, acronym: p.acronym, gender: p.gender,
      count: p.count, bonus: p.bonus, accuracy: p.accuracy,
      requiredTotal: puzzle.required.length,
      finishedMs: p.finishedAt ? elapsedAt(race, p) : null, gaveUp: p.gaveUp === 1, timedOut: !p.finishedAt && !p.gaveUp && !!p.stoppedAt,
      wins: winsByPlayer.get(p.id) || 0,
    })),
    hardest: wordStats.slice(0, Math.min(5, wordStats.length)),
    popularBonus,
    popularNonWords,
    wordStats,
    leadTimeline: timeline,
    expired: now() >= puzzleEndsAt(race.puzzle_date),
    date: race.puzzle_date,
  });
});

app.get("/api/races/:id/definition", (req, res) => {
  const race = getRace(req.params.id);
  if (!race) return res.status(404).json({ error: "race not found" });
  const playerId = String(req.query.playerId || "");
  const word = String(req.query.word || "").toUpperCase();
  if (!/^[A-Z]{3,}$/.test(word)) return res.status(400).json({ error: "invalid word" });
  const found = db.prepare("SELECT 1 FROM finds WHERE race_id = ? AND player_id = ? AND word = ?")
    .get(race.id, playerId, word);
  const me = racePlayers(race.id).find((p) => p.id === playerId);
  const puzzle = getPuzzle(race.puzzle_date, race.mode);
  const resultsUnlocked = me && (race.status === "done" || me.finishedAt || me.gaveUp);
  const resultWord = puzzle.required.includes(word) || puzzle.bonus.includes(word);
  if (!found && !(resultsUnlocked && resultWord))
    return res.status(403).json({ error: "find the word before viewing its definition" });
  const definition = cachedDefinition(word);
  if (!definition) return res.status(404).json({ error: "definition is still loading" });
  res.json({ definition });
});

// Room history for the Yesterday tab: past races (no word spoilers,
// just dates + who raced). Full word lists come from /results (gated).
app.get("/api/rooms/:code/history", (req, res) => {
  const code = String(req.params.code).toUpperCase();
  const limit = Math.min(14, Math.max(1, Number(req.query.limit || 7)));
  const races = db
    .prepare("SELECT id, puzzle_date AS date, mode, status, created_at AS createdAt FROM races WHERE room_code = ? AND mode = ? ORDER BY puzzle_date DESC LIMIT ?")
    .all(code, req.mode, limit);
  const out = races.map((r) => ({
    ...r,
    players: db.prepare("SELECT COUNT(*) AS n FROM race_players WHERE race_id = ?").get(r.id).n,
  }));
  res.json({ roomCode: code, mode: req.mode, races: out });
});

app.get("/api/rooms/:code/king", (req, res) => {
  const code = String(req.params.code).toUpperCase();
  const wins = db.prepare(`SELECT k.* FROM king_history k JOIN races r ON r.id = k.race_id
    WHERE k.room_code = ? AND r.mode = ? ORDER BY r.puzzle_date DESC, k.won_at DESC`).all(code, req.mode);
  const last = wins[0];
  if (!last) return res.json({ mode: req.mode, king: null });
  const player = db.prepare("SELECT * FROM players WHERE id = ?").get(last.player_id);
  let streak = 0;
  for (const w of wins) {
    if (w.player_id === last.player_id) streak++;
    else break;
  }
  const reignDays = Math.max(1, Math.ceil((now() - last.won_at) / 86400000));
  const totalWins = wins.filter(w => w.player_id === player.id).length;
  res.json({ mode: req.mode, king: { nickname: player.nickname, acronym: player.acronym, gender: player.gender, playerId: player.id }, streak, totalWins, reignDays, wonAt: last.won_at });
});

// Admin: manual puzzle entry (fallback) + triggered auto-fetch.
app.post("/api/admin/puzzles", (req, res) => {
  const { date, grid, required, bonus = [] } = req.body || {};
  const mode = req.mode;
  const size = Math.sqrt(grid?.length || 0);
  const minLength = minimumWordLength(mode);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !Array.isArray(grid) || !size || !Number.isInteger(size) ||
      (mode === 'express' && size !== 3) || !grid.every(c => typeof c === 'string' && /^[a-zA-Z]?$/.test(c)) ||
      !Array.isArray(required) || !required.length || !Array.isArray(bonus) ||
      ![...required, ...bonus].every(w => typeof w === 'string' && /^[a-zA-Z]+$/.test(w) && w.length >= minLength && w.length <= grid.length))
    return res.status(400).json({ error: "need {date, mode, square grid[], required[], bonus[]}; Express requires 3×3" });
  savePuzzle({ date, mode, grid, required, bonus, source: "manual" });
  res.json({ ok: true, mode, puzzle: getPuzzle(date, mode) });
});
app.post("/api/admin/fetch", async (req, res) => {
  try {
    const r = await refreshOfficialPuzzles();
    const date = currentPuzzleDate(req.mode);
    const puzzle = getPuzzle(date, req.mode);
    if (!puzzle) return res.status(503).json({ error: 'Today’s selected puzzle is not available yet.' });
    res.json({ ok: true, mode: req.mode, officialToday: r.officialToday, count: r.count, puzzle });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

app.use(express.static(join(root, "public")));

// ---------- WebSocket live updates ----------
const socketsByRace = new Map();
function snapshot(raceId) {
  const race = getRace(raceId);
  if (!race) return null;
  const order = liveRank(race);
  return JSON.stringify({ type: "race", raceId: race.id, mode: race.mode, status: race.status, startsAt: race.starts_at, serverNow: now(), order });
}
function broadcast(raceId) {
  const set = socketsByRace.get(raceId);
  if (!set) return;
  const msg = snapshot(raceId);
  if (!msg) return;
  for (const ws of set) {
    try { ws.send(msg); } catch { /* dead socket */ }
  }
}

async function boot() {
  // After a restart, no old browser session is known to still be visible.
  db.exec('UPDATE play_sessions SET closed_at = seen_at WHERE closed_at IS NULL');
  // Resolve today's REAL puzzle before anyone can join, so the first race
  // of the day is never pinned to a stale fallback date.
  if (!process.env.NO_FETCH) {
    lastPuzzleRetry = now();
    try {
      const r = await refreshOfficialPuzzles();
      console.log(`official puzzles: ${r.count}, today=${r.officialToday}`);
    } catch (err) {
      console.warn("official fetch failed, using stored puzzle:", err.message);
    }
    schedulePuzzleRefresh();
  }
  if (process.env.NO_FETCH) ensurePuzzleFor(currentPuzzleDate());
  const port = Number(process.env.PORT || 3000);
  server.listen(port, "0.0.0.0", () => {
    console.log(`squardle racing on http://localhost:${server.address().port}`);
  });
}

const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws, req) => {
  const u = new URL(req.url, "http://x");
  const raceId = u.searchParams.get("raceId");
  if (!raceId) return ws.close();
  if (!socketsByRace.has(raceId)) socketsByRace.set(raceId, new Set());
  socketsByRace.get(raceId).add(ws);
  try { ws.send(snapshot(raceId)); } catch { /* ignore */ }
  tickAndBroadcast(raceId);
  ws.on('message', raw => {
    try {
      const sub = JSON.parse(raw);
      if (sub.type !== 'spectate') return;
      ws.spectator = spectatorAllowed(raceId, sub.playerId, sub.token, sub.targetId) ? sub : null;
    } catch { /* ignore malformed subscriptions */ }
  });
  ws.on("close", () => socketsByRace.get(raceId)?.delete(ws));
});

// Countdown/done ticker: tick lobby+countdown+live races 2x/sec.
setInterval(() => {
  const races = db.prepare("SELECT * FROM races WHERE status IN ('lobby','countdown','live')").all();
  for (const r of races) {
    const before = r.status + "|" + r.starts_at;
    tickRace(r);
    const after = getRace(r.id);
    if (after.status + "|" + after.starts_at !== before) broadcast(r.id);
  }
}, 500);

boot();
