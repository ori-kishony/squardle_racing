import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('lobby removal requires a member token and an unready peer, broadcasts, and allows rejoining', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'squaredle-lobby-'));
  const dbPath = join(dir, 'race.sqlite3');
  const server = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, PORT: '0', DB_PATH: dbPath, NO_FETCH: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '', db, ws;
  server.stdout.on('data', b => { logs += b; });
  server.stderr.on('data', b => { logs += b; });
  try {
    for (let i = 0; i < 100 && !logs.includes('http://localhost:'); i++) await pause(50);
    const port = logs.match(/http:\/\/localhost:(\d+)/)?.[1];
    assert(port, logs);
    const base = `http://127.0.0.1:${port}`;
    const request = async (path, body, expected = 200) => {
      const response = await fetch(base + path, body ? {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      } : {});
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result));
      return result;
    };
    const joinPlayer = (nickname, roomCode = 'REMOVE') => request('/api/rooms/join', { roomCode, nickname });
    const a = await joinPlayer('Anna'), b = await joinPlayer('Bob'), c = await joinPlayer('Chris');
    const outsider = await joinPlayer('Other room', 'ELSEWHERE');
    const path = `/api/races/${a.raceId}`;
    const body = { playerId: a.playerId, token: a.token, targetId: c.playerId };
    await request(`${path}/remove`, { ...body, token: undefined }, 400);
    await request(`${path}/remove`, { ...body, token: b.token }, 403);
    await request(`${path}/remove`, { ...body, playerId: outsider.playerId, token: outsider.token }, 403);
    await request(`${path}/remove`, { ...body, targetId: a.playerId }, 409);
    await request(`${path}/remove`, { ...body, targetId: outsider.playerId }, 404);
    await request(`${path}/ready`, { playerId: c.playerId, ready: true });
    await request(`${path}/remove`, body, 409);
    await request(`${path}/ready`, { playerId: c.playerId, ready: false });
    for (const player of [a, b]) await request(`${path}/ready`, { playerId: player.playerId, ready: true });
    await request(`${path}/start`, { playerId: a.playerId }, 409);

    ws = new WebSocket(`ws://127.0.0.1:${port}/ws?raceId=${a.raceId}`);
    const messages = [];
    ws.on('message', raw => messages.push(JSON.parse(raw)));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await request(`${path}/remove`, body);
    for (let i = 0; i < 100 && !messages.some(m => m.order.length === 2); i++) await pause(20);
    assert(messages.some(m => m.order.length === 2 && m.order.every(p => p.playerId !== c.playerId)), 'missing removal broadcast');
    const removedView = await request(`${path}?playerId=${c.playerId}`);
    assert(!removedView.players.some(p => p.playerId === c.playerId));
    await request(`${path}/ready`, { playerId: c.playerId, ready: true }, 404);
    await request(`${path}/remove`, { playerId: c.playerId, token: c.token, targetId: b.playerId }, 403);
    await request(`${path}/remove`, body, 404);
    // Removing the blocker lets the remaining ready players start immediately.
    await request(`${path}/start`, { playerId: a.playerId });
    await request(`${path}/remove`, { ...body, targetId: b.playerId }, 409);
    const rejoined = await joinPlayer('Chris');
    assert.equal(rejoined.playerId, c.playerId);
    assert.equal(rejoined.token, c.token);
    const rejoinedView = await request(`${path}?playerId=${c.playerId}`);
    assert.equal(rejoinedView.race.status, 'lobby');
    assert.equal(rejoinedView.myReady, false);
    db = new DatabaseSync(dbPath);
    for (const status of ['live', 'done']) {
      db.prepare('UPDATE races SET status = ? WHERE id = ?').run(status, a.raceId);
      await request(`${path}/remove`, body, 409);
    }
    const regular = await request('/api/rooms/join', { roomCode: 'REMOVE', nickname: 'Anna', mode: 'regular' });
    db.prepare("UPDATE races SET status = 'lobby' WHERE id = ?").run(regular.raceId);
    await request(`/api/races/${regular.raceId}/remove`, body, 409);
  } finally {
    ws?.terminate();
    if (server.exitCode === null && server.signalCode === null) {
      const exited = new Promise(resolve => server.once('exit', resolve));
      server.kill();
      await exited;
    }
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
