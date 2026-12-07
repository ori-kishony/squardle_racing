import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { puzzleDateAt } from '../src/calendar.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
test('spectators receive exact submitted paths and all outcomes, with race and completion gates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'squaredle-spectate-'));
  const dbPath = join(dir, 'test.sqlite3');
  const server = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, PORT: '0', DB_PATH: dbPath, NO_FETCH: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '', db;
  const sockets = [];
  for (const stream of [server.stdout, server.stderr]) stream.on('data', b => logs += b);
  try {
    for (let i = 0; i < 100 && !logs.includes('http://localhost:'); i++) await pause(50);
    const port = logs.match(/http:\/\/localhost:(\d+)/)?.[1];
    assert(port, logs);
    const request = async (path, body, status = 200, token) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json = await response.json();
      assert.equal(response.status, status, JSON.stringify(json));
      return json;
    };
    const grid = ['A', 'B', 'A', 'D', 'C', 'D', 'E', 'F', 'G'];
    const required = ['ABCD', 'ABCDE'];
    await request('/api/admin/puzzles', { mode: 'regular', date: puzzleDateAt(), grid, required, bonus: ['DCBA'] });
    const joinPlayer = (nickname, roomCode = 'WATCH', mode = 'regular') => request('/api/rooms/join', { roomCode, nickname, mode });
    const a = await joinPlayer('Anna'), b = await joinPlayer('Bob'), c = await joinPlayer('Carol');
    const outsider = await joinPlayer('Outsider', 'OTHER');
    const exp = await joinPlayer('Anna', 'WATCH', 'express');
    const racePath = `/api/races/${a.raceId}`;
    const watchPath = (viewer = a, target = b) => `${racePath}/spectate?playerId=${viewer.playerId}&targetId=${target.playerId}`;
    const submit = (p, word, path) => request(`${racePath}/words`, { playerId: p.playerId, word, path });
    await request(`${racePath}/spectate`, null, 403);
    await request(watchPath(), null, 403, a.token); // Still racing.
    for (const word of required) await submit(a, word);
    await request(watchPath(), null, 403);
    await request(watchPath(), null, 403, 'wrong-token');
    await request(watchPath(a, a), null, 403, a.token);
    await request(watchPath(a, outsider), null, 403, a.token);
    await request(watchPath(outsider, b), null, 403, outsider.token);
    await request(`/api/races/${exp.raceId}/spectate?playerId=${a.playerId}&targetId=${b.playerId}`, null, 403, a.token);
    assert.deepEqual((await request(watchPath(), null, 200, a.token)).attempts, []);

    const connect = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?raceId=${a.raceId}`);
      const messages = [];
      ws.on('message', data => messages.push(JSON.parse(data)));
      sockets.push(ws);
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      return { ws, messages };
    };
    const spectator = await connect(), racing = await connect();
    spectator.ws.send(JSON.stringify({ type: 'spectate', playerId: a.playerId, token: a.token, targetId: b.playerId }));
    racing.ws.send(JSON.stringify({ type: 'spectate', playerId: c.playerId, token: c.token, targetId: b.playerId }));
    // A ping/pong ensures both subscription messages were handled before submitting.
    for (const { ws } of [spectator, racing]) await new Promise(resolve => { ws.once('pong', resolve); ws.ping(); });
    const alternatePath = [2, 1, 4, 5]; // ABCD, deliberately different from findPath's route.
    const accepted = await submit(b, 'ABCD', alternatePath);
    await submit(b, 'ABD', [0, 1, 3]); // Too short in Regular.
    await submit(b, 'ABDC', [0, 1, 3, 4]); // Actual rejected swipe.
    await submit(b, 'ABCD', alternatePath); // Already found.
    await submit(b, 'DCBA', [5, 4, 1, 2]); // Bonus.
    const watched = await request(watchPath() + '&after=0', null, 200, a.token);
    assert.deepEqual(watched.view.grid, grid);
    assert.equal(watched.view.requiredFound, 1);
    assert.deepEqual(watched.attempts.map(a => a.result.reason || (a.result.isBonus ? 'bonus' : 'accepted')),
      ['accepted', 'too-short', 'not-in-list', 'already', 'bonus']);
    assert.deepEqual(watched.attempts[0].path, alternatePath);
    assert.deepEqual(watched.attempts[0].result, accepted);
    assert.deepEqual(watched.attempts[2].path, [0, 1, 3, 4]);
    const cursor = watched.attempts.at(-1).id;
    assert.deepEqual((await request(watchPath() + `&after=${cursor}`, null, 200, a.token)).attempts, []);
    assert.equal((await request(watchPath(), null, 200, a.token)).attempts[0].id, cursor);
    await pause(30);
    assert(spectator.messages.some(m => m.type === 'spectate-update'));
    assert(!racing.messages.some(m => m.type === 'spectate-update'));
    assert(racing.messages.every(m => m.type === 'race' && m.order.every(p => !('count' in p) && !('word' in p))));

    // Catch up after a dropped socket, including the target's last guess.
    spectator.ws.close();
    await submit(b, 'ABCDE', [2, 1, 4, 3, 6]);
    const final = await request(watchPath() + `&after=${cursor}`, null, 200, a.token);
    assert.equal(final.attempts.length, 1);
    assert.equal(final.attempts[0].result.finished, true);
    assert(final.view.myFinished);
    await request(`${racePath}/giveup`, { playerId: c.playerId });
    assert((await request(watchPath(c, b), null, 200, c.token)).view.myFinished);

    // Do not trust path metadata from old or modified clients; never render bad indexes.
    const late = await joinPlayer('Late player');
    await submit(late, 'ABCD', [999, -1]);
    const sanitized = await request(watchPath(a, late), null, 200, a.token);
    assert.deepEqual(sanitized.attempts[0].path, [0, 1, 4, 3]);
    db = new DatabaseSync(dbPath);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    for (const ws of sockets) ws.terminate();
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = new Promise(resolve => server.once('exit', resolve)); server.kill(); await stopped;
    }
    db?.close(); rmSync(dir, { recursive: true, force: true });
  }
});
