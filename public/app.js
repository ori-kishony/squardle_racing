// Squaredle Express Racing client (vanilla, mobile-first).
const $ = (id) => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
const roomUsersKey = "roomUsers";
function savedRooms() {
  try { return JSON.parse(store.get(roomUsersKey) || "{}"); } catch { return {}; }
}
function saveRoomUser(roomCode) {
  const users = savedRooms();
  const previous = users[roomCode] || {};
  const raceIds = { express: previous.raceId || "", ...previous.raceIds, [S.mode]: S.raceId };
  users[roomCode] = { nickname: S.nickname, playerId: S.playerId, token: S.token, raceIds };
  store.set(roomUsersKey, JSON.stringify(users));
}

const validMode = mode => mode === "regular" ? "regular" : "express";
const S = {
  mode: validMode(store.get("mode")),
  context: 0,
  roomCode: store.get("roomCode") || "KINGS",
  nickname: store.get("nickname") || "",
  playerId: store.get("playerId") || "",
  token: "",
  spectating: "",
  spectatorCursor: null,
  raceId: "",
  date: "",
  gender: "",
  reviewing: false,
  resultsUnlocked: false,
  grid: null,
  myWords: new Set(),
  myBonus: new Set(),
  requiredFound: 0,
  requiredTotal: 0,
  hints: null,
  faded: null,
  path: [],
  lastPath: [],
  lastFoundWord: "",
  previewWord: "",
  timer: null,
  ws: null,
  wsRetry: null,
  serverSkew: 0,
  wordSort: "az",
  wordTab: "today",
  myWordsOrdered: [],
  lengthBreakdown: null,
  bonusCount: 0,
  myAccuracy: 1,
  invalidGuesses: 0,
  incorrectWordStreak: 0,
  lastMissTaunt: -1,
  lastLeaderId: null,
  editingRoom: false,
  loadingToday: false,
  hardestMetric: "avgMs",
  resultWordStats: [],
};
let playSession = null;
let pageIsOpen = true;
$("roomCode").value = S.roomCode;
if (S.nickname) $("nickname").value = S.nickname;

async function api(path, opts = {}) {
  const r = await fetch(path, {
    cache: 'no-store',
    headers: { "content-type": "application/json" },
    ...opts,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function show(id) {
  for (const v of ["joinView", "lobbyView", "raceView", "resultsView", "adminView"])
    $(v).classList.add("hidden");
  if (id) $(id).classList.remove("hidden");
  refreshPlaySession();
}

function stopPlaySession() {
  const session = playSession;
  playSession = null;
  if (!session) return;
  const body = JSON.stringify({ ...session, active: false });
  const url = `/api/races/${session.raceId}/presence`;
  // A beacon survives tab closure and mobile app/background transitions.
  if (!navigator.sendBeacon?.(url, new Blob([body], { type: 'application/json' })))
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: true }).catch(() => {});
}

function refreshPlaySession(heartbeat = false) {
  const visible = pageIsOpen && document.visibilityState === 'visible' && S.mode === 'regular' &&
    S.raceId && S.token && !S.editingRoom && !S.loadingToday && !S.resultsUnlocked &&
    !$('raceView').classList.contains('hidden');
  if (!visible) { stopPlaySession(); return; }
  if (!playSession) {
    playSession = {
      raceId: S.raceId, playerId: S.playerId, token: S.token,
      sessionId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    };
  } else if (!heartbeat) return;
  const session = playSession;
  api(`/api/races/${session.raceId}/presence`, {
    method: 'POST', body: JSON.stringify({ ...session, active: true }),
  }).then(result => {
    // A restarted server closes old sessions at their last heartbeat.
    if (result.sessionClosed && playSession === session) {
      playSession = null;
      refreshPlaySession();
    }
  }).catch(() => {});
}
document.addEventListener('visibilitychange', () => refreshPlaySession());
window.addEventListener('pagehide', () => { pageIsOpen = false; stopPlaySession(); });
window.addEventListener('pageshow', () => { pageIsOpen = true; refreshPlaySession(); });

function royalTitle(gender) {
  return gender === 'female' ? 'Queen' : gender === 'male' ? 'King' : 'Monarch';
}
function majesty(gender) {
  return gender === 'female' ? 'Her Majesty' : gender === 'male' ? 'His Majesty' : 'Their Majesty';
}
async function refreshKing() {
  try {
    const context = S.context;
    const k = await api(`/api/rooms/${encodeURIComponent(S.roomCode)}/king?mode=${S.mode}`);
    if (context !== S.context) return;
    if (k.king) {
      $("kingBanner").classList.remove("hidden");
      $("kingBanner").textContent =
        `👑 ${modeLabel()}: ${majesty(k.king.gender)}, ${royalTitle(k.king.gender)} ${k.king.nickname} — ${k.reignDays}-day reign · ${k.streak}-win streak · ${k.totalWins} total wins`;
    } else $("kingBanner").classList.add("hidden");
  } catch { /* no king yet */ }
}

// ---------- join / lobby ----------
function useJoinedRace(j) {
  $('lobbyError').textContent = '';
  if (S.raceId !== j.raceId) {
    closeGiveUpDialog();
    stopWatching();
    S.reviewing = false; S.resultsUnlocked = false;
    S.incorrectWordStreak = 0; S.lastMissTaunt = -1;
    S.lastLeaderId = null;
    S.grid = null; S.path = []; S.lastPath = []; S.lastFoundWord = ''; S.previewWord = '';
    S.myWords = new Set(); S.myBonus = new Set(); S.myWordsOrdered = []; S.wordTab = 'today';
    $('board').replaceChildren(); $('board').classList.add('blurred');
    $('wordText').textContent = ''; $('msg').classList.add('hidden');
    stopCountdown();
  }
  S.gender = j.gender || ""; $("gender").value = S.gender;
  S.playerId = j.playerId; S.token = j.token; S.raceId = j.raceId; S.date = j.date;
  store.set('playerId', S.playerId);
  if (S.mode === 'express') store.set('raceId', S.raceId);
  saveRoomUser(S.roomCode);
  S.loadingToday = false;
  $('dailyPuzzleNote').classList.add('hidden');
}

$("joinBtn").onclick = async () => {
  const context = ++S.context;
  disconnect();
  try {
    S.roomCode = ($("roomCode").value || "KINGS").trim().toUpperCase().slice(0,12) || "KINGS";
    S.nickname = $("nickname").value.trim();
    if (!S.nickname) return alert("Pick a nickname");
    store.set("roomCode", S.roomCode);
    store.set("nickname", S.nickname);
    const j = await api("/api/rooms/join", {
      method: "POST",
      body: JSON.stringify({ roomCode: S.roomCode, nickname: S.nickname, gender: $("gender").value, mode: S.mode }),
    });
    if (context !== S.context) return;
    useJoinedRace(j);
    S.editingRoom = false;
    $("changeRoomBtn").classList.remove("hidden");
    connect();
    await sync();
    await refreshKing();
  } catch (err) { if (context === S.context) { S.editingRoom = true; show("joinView"); alert(err.message); } }
};

$("roomCode").addEventListener("input", () => {
  const saved = savedRooms()[($("roomCode").value || "KINGS").trim().toUpperCase()];
  if (saved?.nickname) $("nickname").value = saved.nickname;
});
$("changeRoomBtn").onclick = () => {
  $("roomCode").value = S.roomCode;
  $("nickname").value = savedRooms()[S.roomCode]?.nickname || S.nickname;
  $("gender").value = S.gender;
  S.context++;
  closeGiveUpDialog();
  stopWatching();
  S.editingRoom = true;
  stopCountdown();
  show("joinView");
};

$("readyBtn").onclick = async () => {
  const context = S.context;
  const me = (await sync())?.players.find((p) => p.playerId === S.playerId);
  if (context !== S.context || S.mode !== "express") return;
  await api(`/api/races/${S.raceId}/ready`, {
    method: "POST",
    body: JSON.stringify({ playerId: S.playerId, ready: !(me && me.ready) }),
  });
  await sync();
};

$("startBtn").onclick = async () => {
  await api(`/api/races/${S.raceId}/start`, {
    method: "POST",
    body: JSON.stringify({ playerId: S.playerId }),
  });
  await sync();
};

const removingPlayers = new Set();
$('playerList').onclick = async (event) => {
  const button = event.target.closest('button[data-remove-player]');
  if (!button) return;
  const targetId = button.dataset.removePlayer;
  if (removingPlayers.has(targetId)) return;
  const context = S.context;
  removingPlayers.add(targetId);
  button.disabled = true;
  $('lobbyError').textContent = '';
  try {
    await api(`/api/races/${S.raceId}/remove`, {
      method: 'POST', body: JSON.stringify({ playerId: S.playerId, token: S.token, targetId }),
    });
    if (context === S.context) await sync();
  } catch (err) {
    if (context === S.context) $('lobbyError').textContent = err.message;
  } finally {
    removingPlayers.delete(targetId);
    button.disabled = false;
  }
};

let syncInFlight;
function sync() {
  if (!S.raceId) return Promise.resolve(null);
  const key = `${S.context}:${S.raceId}`;
  if (syncInFlight?.key === key) return syncInFlight.promise;
  const pending = { key, promise: syncRace() };
  syncInFlight = pending;
  pending.promise.finally(() => { if (syncInFlight === pending) syncInFlight = null; }).catch(() => {});
  return pending.promise;
}

async function syncRace() {
  const context = S.context;
  const raceId = S.raceId;
  let v = await api(`/api/races/${raceId}?playerId=${encodeURIComponent(S.playerId)}`);
  if (context !== S.context || S.raceId !== raceId || S.editingRoom) return null;
  const currentDate = v.race.currentDate || (await api(`/api/today?mode=${S.mode}`)).date;
  if (v.race.date !== currentDate) {
    S.loadingToday = true;
    stopCountdown();
    show('joinView');
    $('dailyPuzzleNote').textContent = 'Loading today’s puzzle…';
    $('dailyPuzzleNote').classList.remove('hidden');
    try {
      const j = await api('/api/rooms/join', {
        method: 'POST', body: JSON.stringify({ roomCode: S.roomCode, nickname: S.nickname, mode: S.mode }),
      });
      if (context !== S.context || S.raceId !== raceId || S.editingRoom) return null;
      useJoinedRace(j);
      connect();
      v = await api(`/api/races/${S.raceId}?playerId=${encodeURIComponent(S.playerId)}`);
      void refreshKing();
    } catch (err) {
      if (context === S.context) $('dailyPuzzleNote').textContent = `${err.message} Retrying automatically…`;
      throw err;
    }
  }
  if (context !== S.context || v.race.id !== S.raceId || S.editingRoom) return null;
  if (!v.players.some(p => p.playerId === S.playerId)) {
    S.context++;
    disconnect();
    $('connDot').classList.remove('on');
    $('connText').textContent = 'offline';
    S.editingRoom = true;
    $('roomCode').value = S.roomCode;
    $('nickname').value = S.nickname;
    show('joinView');
    $('dailyPuzzleNote').textContent = 'You were removed from the lobby. You can join again when you’re ready to play.';
    $('dailyPuzzleNote').classList.remove('hidden');
    return null;
  }
  S.serverSkew = v.race.serverNow - Date.now();
  render(v);
  if (S.spectating) {
    const targetId = S.spectating;
    const watchVersion = spectatorVersion;
    try {
      const after = S.spectatorCursor === null ? '' : `&after=${S.spectatorCursor}`;
      const watched = await api(`/api/races/${S.raceId}/spectate?playerId=${encodeURIComponent(S.playerId)}&targetId=${encodeURIComponent(targetId)}${after}`, {
        headers: { Authorization: `Bearer ${S.token}` },
      });
      if (context !== S.context || watchVersion !== spectatorVersion || S.editingRoom) return v;
      paintPuzzle(watched.view);
      S.spectatorCursor ??= 0;
      for (const attempt of watched.attempts) {
        if (attempt.id <= S.spectatorCursor) continue;
        S.spectatorCursor = attempt.id;
        spectatorQueue.push(attempt);
      }
      playSpectatorQueue();
    } catch (err) {
      if (context === S.context && watchVersion === spectatorVersion) $('watchStatus').textContent = `${err.message} Retrying…`;
    }
  }
  return v;
}

function render(v) {
  // Live refreshes should not dismiss the room form while the user edits it.
  if (S.editingRoom) return;
  S.date = v.race.date;
  if (v.order) paintRank(v.order);
  const profile = v.players.find(p => p.playerId === S.playerId);
  paintWatchChoices(v);
  if (profile) { S.gender = profile.gender || ''; $('gender').value = S.gender; }
  $("lobbyDate").textContent = `· ${v.race.date} · room ${v.race.roomCode}`;
  if (v.race.status === "lobby" || v.race.status === "countdown") {
    show("lobbyView");
    $("playerList").innerHTML = v.players
      .map((p) => `<li><span class="playerName">${escapeHtml(p.nickname)} <b>${escapeHtml(p.acronym)}</b></span><span class="playerActions"><span class="${p.ready ? "ready" : ""}">${p.ready ? "✓ ready" : "Not ready"}</span>${v.race.status === 'lobby' && !p.ready && p.playerId !== S.playerId ? `<button class="danger removePlayer" data-remove-player="${escapeHtml(p.playerId)}" aria-label="Remove ${escapeHtml(p.nickname)} from lobby" ${removingPlayers.has(p.playerId) ? 'disabled' : ''}>Remove</button>` : ''}</span></li>`)
      .join("");
    const me = v.players.find((p) => p.playerId === S.playerId);
    $("readyBtn").textContent = me && me.ready ? "Not ready" : "I'm Ready";
    const allReady = v.players.length >= 2 && v.players.every((p) => p.ready);
    $("startBtn").classList.toggle("hidden", v.race.status !== "lobby" || !allReady);
  }
  if (v.race.status === "countdown") startCountdown(v.race.startsAt);
  else stopCountdown();

  if (v.race.status === "live" || v.race.status === "done") {
    const resultsUnlocked = v.myFinished || v.race.status === "done";
    S.resultsUnlocked = !!resultsUnlocked;
    if (resultsUnlocked) closeGiveUpDialog();
    if (S.spectating && !resultsUnlocked) stopWatching();
    $('watchingControls').classList.toggle('hidden', !S.spectating);
    if (!resultsUnlocked) S.reviewing = false;
    $('giveUpBtn').classList.toggle('hidden', !!resultsUnlocked);
    $('backToResultsBtn').classList.toggle('hidden', !S.reviewing && !S.spectating);
    $('liveRank').classList.toggle('hidden', S.reviewing || !!S.spectating);
    if (S.spectating) {
      show('raceView');
      const target = v.players.find(p => p.playerId === S.spectating);
      $('watchStatus').textContent = target?.finished ? `${target.nickname} finished! Choose another player or return to results.`
        : target?.gaveUp ? `${target.nickname} gave up. Choose another player or return to results.`
        : v.race.status === 'done' ? 'This race has ended. Return to results.' : 'Watching submitted guesses · the board is read-only.';
      resizeBoard();
      return;
    }
    if (!resultsUnlocked || S.reviewing) {
      if ($("raceView").classList.contains("hidden")) { S.wordTab = S.wordTab || "today"; }
      show("raceView");
    }
    paintPuzzle(v);
    if (resultsUnlocked && !S.reviewing) loadResults();
  }
  if (v.grid) $("board").classList.remove("blurred");
}

function paintPuzzle(v) {
  if (v.grid) buildBoard(v.grid);
  $("reqTotal").textContent = v.requiredCount;
  S.requiredTotal = v.requiredCount;
  S.requiredFound = v.requiredFound ?? v.myWords.length;
  S.myWords = new Set(v.myWords);
  S.myWordsOrdered = v.myWordsOrdered || v.myWords.map((w) => ({ word: w }));
  if (!S.lastFoundWord && S.myWordsOrdered.length) {
    S.lastFoundWord = S.myWordsOrdered[S.myWordsOrdered.length - 1].word;
    paintPath();
  }
  S.myBonus = new Set(v.myBonus || []);
  S.lengthBreakdown = v.lengthBreakdown || null;
  S.bonusCount = v.bonusCount || 0;
  S.myAccuracy = v.myAccuracy ?? 1;
  S.invalidGuesses = v.invalidGuesses || 0;
  // "stale" = server predates the hints fields (needs `npm start` restart).
  S.hints = v.hints === undefined ? "stale" : v.hints;
  S.faded = v.faded || null;
  paintHints();
  paintWordList();
  paintProgress();
}

let spectatorVersion = 0;
let spectatorQueue = [];
let spectatorTimer = null;
function stopWatching() {
  S.spectating = '';
  S.spectatorCursor = null;
  spectatorVersion++;
  spectatorQueue = [];
  clearTimeout(spectatorTimer); spectatorTimer = null;
  clearTimeout(toastTimer);
  S.path = []; S.lastPath = []; S.previewWord = ''; S.lastFoundWord = '';
  $('msg').classList.add('hidden');
  $('watchingControls').classList.add('hidden');
  S.ws?.readyState === WebSocket.OPEN && S.ws.send(JSON.stringify({ type: 'spectate' }));
}
function paintWatchChoices(v) {
  const available = v.race.status === 'live' && v.myFinished;
  const active = v.players.filter(p => p.playerId !== S.playerId && !p.finished && !p.gaveUp);
  $('watchPlayers').classList.toggle('hidden', !available || !active.length);
  for (const id of ['watchPlayer', 'watchTarget']) {
    const select = $(id);
    const options = active.slice();
    const current = v.players.find(p => p.playerId === S.spectating);
    if (id === 'watchTarget' && current && !options.includes(current)) options.unshift(current);
    const html = options.map(p => `<option value="${escapeHtml(p.playerId)}">${escapeHtml(p.nickname)}${p.finished ? ' — finished' : p.gaveUp ? ' — gave up' : ''}</option>`).join('');
    if (select.dataset.options !== html) {
      const selected = select.value;
      select.innerHTML = html;
      select.dataset.options = html;
      if (options.some(p => p.playerId === selected)) select.value = selected;
    }
    if (id === 'watchTarget') select.value = S.spectating;
  }
}
function subscribeToPlayer() {
  if (S.ws?.readyState === WebSocket.OPEN && S.spectating)
    S.ws.send(JSON.stringify({ type: 'spectate', playerId: S.playerId, token: S.token, targetId: S.spectating }));
}
async function startWatching(targetId) {
  if (!targetId || !S.resultsUnlocked) return;
  stopWatching();
  S.spectating = targetId;
  S.reviewing = false;
  S.wordTab = 'today';
  S.incorrectWordStreak = 0;
  S.myWords = new Set(); S.myBonus = new Set(); S.myWordsOrdered = [];
  S.path = []; paintPath();
  subscribeToPlayer();
  await sync();
  if (S.spectating === targetId) resizeBoard();
}
function playSpectatorQueue() {
  if (spectatorTimer || !spectatorQueue.length || !S.spectating) return;
  const attempt = spectatorQueue.shift();
  S.path = attempt.path;
  S.previewWord = attempt.word;
  paintPath();
  showGuessFeedback(attempt.result, attempt.path);
  spectatorTimer = setTimeout(() => { spectatorTimer = null; playSpectatorQueue(); }, 900);
}
$('watchBtn').onclick = () => startWatching($('watchPlayer').value);
$('watchTarget').onchange = () => startWatching($('watchTarget').value);

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------- countdown (server-time synced) ----------
let cdInt = null;
function startCountdown(startsAt) {
  show("lobbyView");
  $("countdownOverlay").classList.remove("hidden");
  clearInterval(cdInt);
  const tick = () => {
    const left = Math.max(0, startsAt - (Date.now() + S.serverSkew));
    $("countdownNum").textContent = left > 4000 ? "5" : left > 3000 ? "4" : left > 2000 ? "3" : left > 1000 ? "2" : "1";
    if (left <= 0) { stopCountdown(); sync(); }
  };
  tick();
  cdInt = setInterval(tick, 200);
}
function stopCountdown() {
  clearInterval(cdInt);
  $("countdownOverlay").classList.add("hidden");
}

// ---------- board (original-style tiles + drag line) ----------
function buildBoard(grid) {
  if (S.grid && JSON.stringify(S.grid) === JSON.stringify(grid)) return;
  S.grid = grid;
  const b = $("board");
  b.innerHTML = "";
  const size = Math.sqrt(grid.length);
  b.style.setProperty("--board-size", size);
  b.style.setProperty("--board-gap", `${10.5 / size}%`);
  b.style.setProperty("--letter-scale", 4 / size);
  b.classList.remove("blurred");
  grid.forEach((ch, i) => {
    const btn = document.createElement("button");
    btn.className = ch ? "cell" : "cell blank";
    btn.disabled = !ch;
    if (!ch) btn.setAttribute("aria-hidden", "true");
    btn.dataset.i = i;
    const letter = document.createElement("span");
    letter.className = "letter";
    letter.textContent = ch;
    const start = document.createElement("span");
    start.className = "corner start";
    const use = document.createElement("span");
    use.className = "corner use";
    btn.append(letter, start, use);
    b.appendChild(btn);
  });
  resizeBoard();
}

// Use Squaredle's resizeBoard proportions, including its board-relative unit.
function resizeBoard() {
  const box = $("boardBox");
  box.style.width = "";
  const width = Math.floor(box.getBoundingClientRect().width);
  if (!width) return;
  box.style.width = `${width}px`;
  box.style.fontSize = `${Math.round(.13 * width)}px`;
  box.style.setProperty("--unit", `${.014 * width}px`);
  redrawSvg();
}

function fmtCount(n) {
  if (!n) return "";
  return n >= 10 ? "+" : String(n);
}

// Progressive red/gray corner numbers + fade (mirror of the original perks).
function paintHints() {
  const cells = $("board").children;
  if (!cells.length) return;
  const h = S.hints;
  for (let i = 0; i < cells.length; i++) {
    const startEl = cells[i].querySelector(".corner.start");
    const useEl = cells[i].querySelector(".corner.use");
    if (startEl) startEl.textContent = h && h.startUnlocked && h.startCounts ? fmtCount(h.startCounts[i]) : "";
    if (useEl) useEl.textContent = h && h.useUnlocked && h.useCounts ? fmtCount(h.useCounts[i]) : "";
    cells[i].classList.toggle("faded", !!(S.faded && S.faded[i]));
  }
  if (!h) {
    $("hintNote").textContent = "";
  } else if (h === "stale") {
    $("hintNote").textContent = "Hints need the new server code — restart `npm start`.";
  } else if (!h.startUnlocked) {
    $("hintNote").textContent = `Find ${h.startAt} words to reveal starting-letter counts.`;
  } else if (!h.useUnlocked) {
    $("hintNote").textContent = `Find ${h.useAt} words to reveal tile-usage counts.`;
  } else {
    $("hintNote").textContent = "Red = words starting here · gray = words using this square.";
  }
}

function cellAt(i) { return $("board").children[i]; }
function adjacent(a, b) {
  const size = Math.sqrt(S.grid.length);
  const ar = Math.floor(a / size), ac = a % size, br = Math.floor(b / size), bc = b % size;
  return Math.max(Math.abs(ar - br), Math.abs(ac - bc)) === 1;
}

function cellCenter(i) {
  const box = $("boardBox").getBoundingClientRect();
  const r = cellAt(i).getBoundingClientRect();
  return { x: r.left - box.left + r.width / 2, y: r.top - box.top + r.height / 2 };
}

function redrawSvg() {
  const svg = $("dragSvg");
  const box = $("boardBox").getBoundingClientRect();
  svg.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`);
  svg.innerHTML = "";
  if (!S.path.length) return;
  const ns = "http://www.w3.org/2000/svg";
  const pts = S.path.map(cellCenter).map((p) => `${p.x},${p.y}`).join(" ");
  const line = document.createElementNS(ns, "polyline");
  line.setAttribute("points", pts);
  svg.appendChild(line);
  for (const p of S.path.map(cellCenter)) {
    const c = document.createElementNS(ns, "circle");
    c.setAttribute("cx", p.x);
    c.setAttribute("cy", p.y);
    c.setAttribute("r", 7);
    svg.appendChild(c);
  }
}

function paintPath() {
  [...$("board").children].forEach((c) => c.classList.remove("sel"));
  for (const i of S.path) cellAt(i).classList.add("sel");
  const preview = $("wordText");
  preview.textContent = S.path.length ? S.path.map((i) => S.grid[i]).join("") : S.previewWord || S.lastFoundWord;
  preview.disabled = !!S.path.length || !isFoundWord(preview.textContent);
  preview.classList.toggle("hidden", !preview.textContent);
  redrawSvg();
}
function isFoundWord(word) {
  return !!word && (word === S.lastFoundWord || S.myWords.has(word) || S.myBonus.has(word));
}
window.addEventListener("resize", resizeBoard);

let dragging = false;
let dragPointerId = null;
function cellFromPoint(x, y) {
  const el = document.elementFromPoint(x, y);
  const cell = el && el.closest ? el.closest(".cell") : null;
  if (!cell || cell.disabled) return null;

  // Shrink the effective target inward from each tile edge. This leaves a
  // small dead zone at corners/gaps, making diagonal swipes less likely to
  // pick up an unintended neighboring tile.
  const r = cell.getBoundingClientRect();
  const insetX = r.width * 0.15;
  const insetY = r.height * 0.15;
  return x >= r.left + insetX && x <= r.right - insetX &&
    y >= r.top + insetY && y <= r.bottom - insetY ? cell : null;
}
function pushCell(cell) {
  if (!cell) return;
  const i = Number(cell.dataset.i);
  if (S.path.includes(i)) {
    // backtrack to tapped cell
    S.path = S.path.slice(0, S.path.indexOf(i) + 1);
  } else if (S.path.length && adjacent(S.path[S.path.length - 1], i)) {
    S.path.push(i);
  }
  paintPath();
}
document.addEventListener("pointerdown", (e) => {
  const c = cellFromPoint(e.clientX, e.clientY);
  if (S.resultsUnlocked || !c || !S.grid || $("board").classList.contains("blurred")) return;
  e.preventDefault();
  dragging = true;
  dragPointerId = e.pointerId;
  clearTimeout(toastTimer);
  $("msg").classList.add("hidden");
  S.path = [Number(c.dataset.i)];
  paintPath();
});
document.addEventListener("pointermove", (e) => {
  if (!dragging || (dragPointerId !== null && e.pointerId !== dragPointerId)) return;
  // elementFromPoint so finger-slides work on touch (no pointerover while touching).
  pushCell(cellFromPoint(e.clientX, e.clientY));
});
function endDrag(e) {
  if (!dragging || (e && dragPointerId !== null && e.pointerId !== dragPointerId)) return;
  dragging = false;
  dragPointerId = null;
  if (!S.grid) return;
  const w = S.path.map((i) => S.grid[i]).join("");
  S.lastPath = [...S.path];
  S.previewWord = w;
  S.path = [];
  paintPath();
  if (w.length) submitWord(w, S.lastPath);
}
document.addEventListener("pointerup", endDrag);
document.addEventListener("pointercancel", () => {
  if (!dragging) return;
  dragging = false; dragPointerId = null; S.path = []; paintPath();
});

let toastTimer = null;
function toast(text, success = false, duration = 1800) {
  const m = $("msg");
  m.textContent = text;
  m.classList.toggle("success", success);
  m.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => m.classList.add("hidden"), duration);
}

const missTaunts = [
  "Getting desperate?",
  "Bold of you to call that a word.",
  "The dictionary would like a word.",
  "Have you tried using actual words?",
  "Five misses. One very confused dictionary.",
  "That's certainly… a collection of letters.",
];

function nextMissTaunt() {
  // Pick randomly without repeating the previous taunt.
  const choices = S.lastMissTaunt < 0 ? missTaunts.length : missTaunts.length - 1;
  let index = Math.floor(Math.random() * choices);
  if (S.lastMissTaunt >= 0 && index >= S.lastMissTaunt) index++;
  S.lastMissTaunt = index;
  return missTaunts[index];
}

function popCells(cells) {
  for (const i of cells) {
    const el = cellAt(i);
    if (!el) continue;
    el.classList.remove("pop");
    void el.offsetWidth;
    el.classList.add("pop");
  }
  setTimeout(() => {
    for (const i of cells) cellAt(i)?.classList.remove("pop");
  }, 500);
}

// Original Solution.scoreWord values. Bonus words do not earn points.
function wordPoints(word) {
  const scores = [0, 0, 0, 0, 5, 8, 12, 16, 22, 30, 38, 46, 58, 68, 80, 90, 100];
  return scores[word.length] ?? (word.length - 1) * (word.length - 2) / 2;
}

async function submitWord(w, path) {
  const context = S.context;
  try {
    const r = await api(`/api/races/${S.raceId}/words`, {
      method: "POST",
      body: JSON.stringify({ playerId: S.playerId, word: w, path }),
    });
    if (context !== S.context) return;
    showGuessFeedback(r, path);
    if (!r.ok) return;
    await sync();
    if (context === S.context && r.finished) loadResults();
  } catch (e) { if (context === S.context) toast(e.message); }
}

function showGuessFeedback(r, path) {
  if (!r.ok) {
    if (r.reason === "not-in-list") {
      S.incorrectWordStreak++;
      if (S.incorrectWordStreak % 5 === 0) {
        toast(nextMissTaunt(), false, 3200);
        return;
      }
    } else if (r.reason === "already") {
      S.incorrectWordStreak = 0;
    }
    toast(r.reason === "already" ? "Already found" : r.reason === "not-in-list" ? "Not in word list" : r.reason === "too-short" ? "Too short" : r.reason === "no-path" ? "No path on grid" : r.reason);
    return;
  }
  S.incorrectWordStreak = 0;
  popCells(path);
  S.lastFoundWord = r.word;
  paintPath();
  const points = wordPoints(r.word);
  let message = r.isBonus ? "Bonus word found!" : `+${points} point${points === 1 ? "" : "s"}`;
  if (r.firstInRoom) message += " · 🎉 First!";
  if (r.finished) message += " · 🏁 100% — waiting for the group…";
  toast(message, true, r.firstInRoom || r.finished ? 3200 : 1800);
}

function paintProgress() {
  const found = S.requiredFound;
  const total = S.requiredTotal || "?";
  $("progressFound").textContent = found;
  $("progressTotal").textContent = total;
  const bar = $("starBar");
  bar.innerHTML = "";
  const n = typeof total === "number" && total > 0 ? total : 0;
  const frac = n ? Math.min(1, found / n) : 0;
  const hints = S.hints && S.hints !== "stale" ? S.hints : null;
  const thresholds = hints
    ? [
        { count: hints.startAt, label: "Red starting-letter hint" },
        { count: hints.useAt, label: "Gray tile-usage hint" },
      ]
    : [];
  const track = document.createElement("span");
  track.className = "hintTrack";
  const fill = document.createElement("span");
  fill.className = "hintTrackFill";
  fill.style.width = `${frac * 100}%`;
  track.appendChild(fill);
  for (const { count, label } of thresholds) {
    const marker = document.createElement("span");
    marker.className = "hintMarker" + (found >= count ? " on" : "");
    marker.textContent = "★";
    marker.title = `Find ${count} words: ${label}`;
    marker.style.left = `${n ? (count / n) * 100 : 0}%`;
    track.appendChild(marker);
  }
  bar.appendChild(track);
}

function fmtAcc(a) {
  return `${Math.round((a ?? 1) * 100)}%`;
}

function paintWordList() {
  $("foundCount").textContent = S.requiredFound;
  $("accChip").textContent = `🎯 ${fmtAcc(S.myAccuracy)}`;
  $("accChip").title = `Accuracy ${fmtAcc(S.myAccuracy)} — only invalid words hurt (${S.invalidGuesses || 0} misses)`;
  const isToday = (S.wordTab || "today") === "today";
  $("tabToday").classList.toggle("on", isToday);
  $("tabYesterday").classList.toggle("on", !isToday);
  $("sortAZ").classList.toggle("on", (S.wordSort || "az") === "az");
  $("sortFound").classList.toggle("on", S.wordSort === "found");
  $("foundGroups").classList.toggle("hidden", !isToday);
  $("lenSummary").classList.toggle("hidden", !isToday);
  $("yesterdayPane").classList.toggle("hidden", isToday);
  if (!isToday) { loadYesterday(); return; }
  // Missing-by-length: counts only, never the words (no spoiler while live).
  if (S.lengthBreakdown) {
    $("lenSummary").innerHTML = S.lengthBreakdown
      .map((g) => `<span class="lenChip${g.found >= g.total ? " done" : ""}">${g.len}L: ${g.found}/${g.total}</span>`)
      .join("");
    const bonusFound = orderBonusWords().length;
    if (S.bonusCount) $("lenSummary").innerHTML += `<span class="lenChip">Bonus: ${bonusFound}/${S.bonusCount}</span>`;
  } else $("lenSummary").innerHTML = "";
  paintFound();
}

function paintFound() {
  const order = S.myWordsOrdered && S.myWordsOrdered.length ? S.myWordsOrdered : [...S.myWords].map((word) => ({ word }));
  const groups = new Map();
  const bonus = [];
  for (const e of order) {
    if (e.isBonus || S.myBonus.has(e.word)) { bonus.push(e); continue; }
    const w = e.word;
    const len = w.length;
    if (!groups.has(len)) groups.set(len, []);
    groups.get(len).push(e);
  }
  const totals = new Map((S.lengthBreakdown || []).map((g) => [g.len, g.total]));
  const lens = [...new Set([...groups.keys(), ...totals.keys()])].sort((a, b) => a - b);
  const byFound = S.wordSort === "found";
  const regularHtml = lens.length
    ? lens.map((len) => {
        let chips = groups.get(len) || [];
        if (!byFound) chips = [...chips].sort((a, b) => (a.word < b.word ? -1 : 1));
        const total = totals.get(len);
        const head = total != null ? `${len} letters — ${chips.length}/${total} (${Math.max(0, total - chips.length)} left)` : `${len} letters`;
        return `<div class="foundGroup"><h4>${head}</h4><div class="wordChips">${
          chips.length
            ? chips.map((e) => `<button class="wordChip ${S.myBonus.has(e.word) ? "bonus" : ""}" data-word="${e.word}">${e.word}</button>`).join("")
            : `<span class="hint">—</span>`
        }</div></div>`;
      }).join("")
    : ``;
  const sortedBonus = byFound ? bonus : [...bonus].sort((a, b) => (a.word < b.word ? -1 : 1));
  const bonusHtml = S.bonusCount ? `<div class="foundGroup"><h4>Bonus words — ${bonus.length}/${S.bonusCount}</h4><div class="wordChips">${sortedBonus.length
    ? sortedBonus.map((e) => `<button class="wordChip bonus" data-word="${e.word}">${e.word}</button>`).join("")
    : `<span class="hint">—</span>`}</div></div>` : "";
  $("foundGroups").innerHTML = regularHtml || bonusHtml
    ? regularHtml + bonusHtml
    : `<p class="hint">Drag across letters to find words.</p>`;
}

function orderBonusWords() {
  return (S.myWordsOrdered || []).filter((e) => e.isBonus || S.myBonus.has(e.word));
}

// Tap a word → definition (free dictionary API, cached, Wiktionary fallback).
const defCache = new Map();
let defLookupId = 0;
async function fetchDefinition(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}
async function showDef(word) {
  const w = String(word || "").toUpperCase();
  const lookupId = ++defLookupId;
  $("defModal").classList.remove("hidden");
  $("defWord").textContent = w;
  if (defCache.has(w)) { $("defText").textContent = defCache.get(w); return; }
  $("defText").textContent = "Looking up…";
  try {
    const local = await fetch(`/api/races/${encodeURIComponent(S.raceId)}/definition?playerId=${encodeURIComponent(S.playerId)}&word=${encodeURIComponent(w)}`);
    if (local.ok) {
      const { definition } = await local.json();
      defCache.set(w, definition);
      if (lookupId === defLookupId) $("defText").textContent = definition;
      return;
    }
  } catch { /* use the live providers if the local cache is unavailable */ }
  const slug = encodeURIComponent(w.toLowerCase());
  const fromDictionaryApi = async () => {
    const r = await fetchDefinition(`https://api.dictionaryapi.dev/api/v2/entries/en/${slug}`);
    if (!r.ok) throw new Error("No dictionary entry");
    const j = await r.json();
    const d = j?.[0]?.meanings?.[0]?.definitions?.[0]?.definition;
    if (!d) throw new Error("No definition in response");
    return d;
  };
  const fromWiktionary = async () => {
    const r = await fetchDefinition(`https://en.wiktionary.org/api/rest_v1/page/definition/${slug}`);
    if (!r.ok) throw new Error("No Wiktionary entry");
    const j = await r.json();
    const d = j?.en?.[0]?.definitions?.[0]?.definition;
    if (!d) throw new Error("No definition in response");
    return String(d).replace(/<[^>]+>/g, "");
  };
  try {
    const definition = await Promise.any([fromDictionaryApi(), fromWiktionary()]);
    defCache.set(w, definition);
    if (lookupId === defLookupId) $("defText").textContent = definition;
  } catch {
    if (lookupId === defLookupId) $("defText").textContent = "No definition found.";
  }
}
document.addEventListener("click", (e) => {
  const chip = e.target.closest?.(".wordChip[data-word]");
  if (chip) showDef(chip.dataset.word);
  const preview = e.target.closest?.("#wordText");
  if (preview && !preview.disabled && isFoundWord(preview.textContent)) showDef(preview.textContent);
  if (e.target.closest?.("#defClose") || e.target.id === "defModal") {
    defLookupId++;
    $("defModal").classList.add("hidden");
  }
});

$("tabToday").onclick = () => { S.wordTab = "today"; paintWordList(); };
$("tabYesterday").onclick = () => { S.wordTab = "yesterday"; paintWordList(); };
$("sortAZ").onclick = () => { S.wordSort = "az"; paintWordList(); };
$("sortFound").onclick = () => { S.wordSort = "found"; paintWordList(); };

async function loadYesterday() {
  const context = S.context;
  const pane = $("yesterdayPane");
  pane.innerHTML = `<p class="hint">Loading yesterday…</p>`;
  try {
    const h = await api(`/api/rooms/${encodeURIComponent(S.roomCode)}/history?limit=7&mode=${S.mode}`);
    if (context !== S.context) return;
    const past = (h.races || []).filter((r) => r.date !== S.date).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
    if (!past) { pane.innerHTML = `<p class="hint">No yesterday race in this room yet.</p>`; return; }
    const r = await api(`/api/races/${past.id}/results?playerId=${encodeURIComponent(S.playerId)}`);
    if (context !== S.context) return;
    const groups = new Map();
    for (const s of r.wordStats || []) {
      const len = s.word.length;
      if (!groups.has(len)) groups.set(len, []);
      groups.get(len).push(s);
    }
    pane.innerHTML = `<p class="hint">Yesterday ${r.date} — ${r.status}${r.standings?.length ? ` · 👑 ${escapeHtml(r.standings[0].nickname)}` : ""}</p>` +
      [...groups.keys()].sort((a, b) => a - b).map((len) =>
        `<div class="foundGroup"><h4>${len} letters (${groups.get(len).length})</h4><div class="wordChips">${
          groups.get(len).map((s) => `<button class="wordChip" data-word="${s.word}" title="found by ${s.foundBy}/${s.totalPlayers}">${s.word}</button>`).join("")
        }</div></div>`).join("");
  } catch (e) { if (context === S.context) pane.innerHTML = `<p class="hint">Yesterday locked until that race ends.</p>`; }
}

let giveUpRequest = null;
function closeGiveUpDialog() {
  if ($('giveUpDialog').open) $('giveUpDialog').close();
}
$('giveUpBtn').onclick = () => {
  if (S.resultsUnlocked || giveUpRequest) return;
  $('giveUpError').classList.add('hidden');
  $('giveUpConfirm').disabled = false;
  $('giveUpConfirm').textContent = 'Give up';
  if (!$('giveUpDialog').open) $('giveUpDialog').showModal();
};
$('giveUpCancel').onclick = closeGiveUpDialog;
$('giveUpDialog').addEventListener('cancel', event => { if (giveUpRequest) event.preventDefault(); });
$('giveUpConfirm').onclick = async () => {
  if (giveUpRequest) return;
  const request = { context: S.context, raceId: S.raceId, playerId: S.playerId };
  giveUpRequest = request;
  $('giveUpCancel').disabled = true;
  $('giveUpConfirm').disabled = true;
  $('giveUpConfirm').textContent = 'Ending attempt…';
  $('giveUpError').classList.add('hidden');
  try {
    const view = await api(`/api/races/${request.raceId}/giveup`, {
      method: 'POST', body: JSON.stringify({ playerId: request.playerId }),
    });
    if (request.context !== S.context || request.raceId !== S.raceId) return;
    closeGiveUpDialog();
    render(view);
    await sync();
  } catch (err) {
    if (request.context !== S.context || request.raceId !== S.raceId) return;
    $('giveUpError').textContent = `Could not end your attempt: ${err.message}. Please try again.`;
    $('giveUpError').classList.remove('hidden');
  } finally {
    if (giveUpRequest === request) giveUpRequest = null;
    $('giveUpCancel').disabled = false;
    $('giveUpConfirm').disabled = false;
    $('giveUpConfirm').textContent = 'Give up';
  }
};

// ---------- live rank (first two letters) + results ----------
function paintRank(order) {
  const leaderId = order[0]?.playerId || null;
  const tookLead = S.lastLeaderId !== null && leaderId !== null && leaderId !== S.lastLeaderId;
  const previousCrown = $("liveRank").querySelector(".leaderCrown");
  $("liveRank").innerHTML = order
    .map((p, i) => `<span class="chip ${i === 0 ? "lead" : ""} ${p.finished ? "done" : ""}">${i === 0 ? '<span class="leaderCrown" aria-hidden="true">👑</span> ' : ''}${escapeHtml(Array.from(p.nickname || "").slice(0, 2).join("").toUpperCase())}${p.finished ? " 🏁" : ""}</span>`)
    .join('<span>›</span>');
  let crown = $("liveRank").querySelector(".leaderCrown");
  if (crown && previousCrown && leaderId === S.lastLeaderId) {
    crown.replaceWith(previousCrown);
    crown = previousCrown;
  }
  if (crown && tookLead) {
    crown.classList.add("wobble");
    crown.addEventListener("animationend", () => crown.classList.remove("wobble"), { once: true });
  }
  S.lastLeaderId = leaderId;
}

function paintHardest() {
  const median = S.hardestMetric === "medianMs";
  $("hardestTimeHeading").textContent = median ? "Median time" : "Avg. time";
  for (const [id, active] of [["hardestAverage", !median], ["hardestMedian", median]]) {
    $(id).classList.toggle("on", active);
    $(id).setAttribute("aria-pressed", String(active));
  }
  $("hardest").innerHTML = [...S.resultWordStats]
    .sort((a, b) => b[S.hardestMetric] - a[S.hardestMetric] || a.word.localeCompare(b.word))
    .slice(0, 5)
    .map((h) => `<tr><th scope="row"><button class="wordChip" data-word="${escapeHtml(h.word)}">${escapeHtml(h.word)}</button></th><td>${fmtMs(h[S.hardestMetric])}</td><td>${h.firstBy ? escapeHtml(h.firstBy) : "—"}</td></tr>`)
    .join("");
}
for (const [id, metric] of [["hardestAverage", "avgMs"], ["hardestMedian", "medianMs"]]) {
  $(id).onclick = () => {
    S.hardestMetric = metric;
    paintHardest();
  };
}

$('reviewPuzzleBtn').onclick = async () => {
  S.reviewing = true;
  await sync();
  resizeBoard();
};
$('backToResultsBtn').onclick = () => {
  stopWatching();
  S.reviewing = false;
  loadResults();
};

async function loadResults(force) {
  const context = S.context;
  try {
    const raceId = S.raceId;
    const r = await api(`/api/races/${raceId}/results?playerId=${encodeURIComponent(S.playerId)}`);
    if (context !== S.context || raceId !== S.raceId || S.editingRoom || S.loadingToday || S.reviewing || S.spectating) return;
    show("resultsView");
    $("timeUpNote").classList.toggle("hidden", !r.expired);
    $("todayRaceBtn").classList.toggle("hidden", !r.expired);
    $("standings").innerHTML = r.standings
      .map((s) => `<tr><td class="resultRank">${s.rank}</td><th scope="row">${escapeHtml(s.nickname)}</th><td>${s.count}/${s.requiredTotal} +${s.bonus || 0}</td><td>${s.wins}</td><td>${fmtAcc(s.accuracy)}</td><td>${s.finishedMs != null ? fmtMs(s.finishedMs) : s.gaveUp ? "Gave up" : s.timedOut ? "Time’s up" : "Racing…"}</td></tr>`)
      .join("");
    S.resultWordStats = r.wordStats;
    paintHardest();
    $("popularBonus").innerHTML = r.popularBonus.length
      ? r.popularBonus.map((h) => `<tr><th scope="row"><button class="wordChip bonus" data-word="${escapeHtml(h.word)}">${escapeHtml(h.word)}</button></th><td>${h.foundBy}/${h.totalPlayers} players</td></tr>`).join("")
      : '<tr><td colspan="2" class="hint">No bonus words found yet.</td></tr>';
    $('popularNonWords').innerHTML = r.popularNonWords.length
      ? r.popularNonWords.map(h => `<tr><th scope="row">${escapeHtml(h.word)}</th><td>${h.attempts}</td><td>${h.triedBy}/${h.totalPlayers} players</td></tr>`).join('')
      : '<tr><td colspan="3" class="hint">No non-words tried yet.</td></tr>';
    const winner = r.standings.find(s => s.rank === 1 && s.finishedMs != null);
    $('winnerNote').classList.toggle('hidden', !winner);
    $('winnerNote').textContent = winner ? `👑 ${majesty(winner.gender)}, ${royalTitle(winner.gender)} ${winner.nickname}` : '';
    const me = r.standings.find((s) => s.playerId === S.playerId);
    $("perfectAccuracyNote").classList.toggle("hidden", !(me?.finishedMs != null && me.accuracy === 1));
    void refreshKing();
    const won = me && me.rank === 1 && me.finishedMs != null;
    $("shareCard").textContent = won
      ? `👑 I have been crowned ${royalTitle(me.gender)} of ${gameLabel()} ${r.date} in ${fmtMs(me.finishedMs)}! Dethrone me: ${location.origin}?room=${encodeURIComponent(S.roomCode)}&mode=${S.mode}`
      : `🏁 I finished ${ordinal(me?.rank)} in the ${gameLabel()} ${r.date} (${me?.count}/${me?.requiredTotal}). Race us: ${location.origin}?room=${encodeURIComponent(S.roomCode)}&mode=${S.mode}`;
  } catch { /* not unlocked yet */ }
}
$("todayRaceBtn").onclick = () => $("joinBtn").onclick();
$("copyBtn").onclick = async () => {
  await navigator.clipboard.writeText($("shareCard").textContent).catch(() => {});
  $("copyBtn").textContent = "Copied!";
  setTimeout(() => ($("copyBtn").textContent = "Copy share text"), 1500);
};
function fmtMs(ms) {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
function ordinal(n) {
  if (!n) return "–";
  return n + (["th", "st", "nd", "rd"][n % 100 >= 11 && n % 100 <= 13 ? 0 : Math.min(n % 10, 4)] || "th");
}

// ---------- realtime: WS + polling fallback ----------
function disconnect() {
  stopPlaySession();
  closeGiveUpDialog();
  clearTimeout(S.wsRetry);
  S.wsRetry = null;
  const ws = S.ws;
  S.ws = null;
  try { ws?.close(); } catch {}
  clearInterval(S.timer);
  stopCountdown();
}
function connect() {
  disconnect();
  const context = S.context;
  const raceId = S.raceId;
  openSocket(context, raceId);
  let pollTicks = 0;
  S.timer = setInterval(() => {
    // Includes rankings even when the live socket silently stops delivering.
    if (++pollTicks % 4 === 0) refreshPlaySession(true);
    if (S.spectating || pollTicks % 4 === 0) sync().catch(() => {});
  }, 1000);
}

function openSocket(context, raceId) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws?raceId=${encodeURIComponent(raceId)}`);
  S.ws = ws;
  ws.onopen = () => { if (S.ws !== ws) return; $("connDot").classList.add("on"); $("connText").textContent = "live"; subscribeToPlayer(); };
  ws.onclose = () => {
    if (S.ws !== ws) return;
    $("connDot").classList.remove("on"); $("connText").textContent = "reconnecting…";
    S.wsRetry = setTimeout(() => {
      S.wsRetry = null;
      if (S.ws === ws && context === S.context && raceId === S.raceId && !S.editingRoom)
        openSocket(context, raceId);
    }, 1000);
  };
  ws.onmessage = (ev) => {
    if (S.ws !== ws || context !== S.context || raceId !== S.raceId || S.loadingToday || S.editingRoom) return;
    try {
      const m = JSON.parse(ev.data);
      if (m.type === 'spectate-update') { sync().catch(() => {}); return; }
      S.serverSkew = m.serverNow - Date.now();
      if (m.status === "countdown") startCountdown(m.startsAt);
      else stopCountdown();
      paintRank(m.order);
      sync().catch(() => {}); // refresh lobby/ready list, grid reveal, finish
    } catch {}
  };
}

// ---------- admin ----------
$("adminLink").onclick = (e) => {
  e.preventDefault();
  show("adminView");
  const context = S.context;
  api(`/api/today?mode=${S.mode}`).then((t) => {
    if (context !== S.context) return;
    S.date = t.date;
    $("puzzleSource").textContent = `Today ${t.date}: ${t.requiredCount} required + ${t.bonusCount} bonus (source: ${t.source})`;
  }).catch(e => { if (context === S.context) $("puzzleSource").textContent = e.message; });
};
$("adminFetch").onclick = async () => {
  const context = S.context;
  $("adminMsg").textContent = "fetching official site…";
  try {
    const r = await api("/api/admin/fetch", { method: "POST", body: JSON.stringify({ mode: S.mode }) });
    if (context !== S.context) return;
    $("adminMsg").textContent = `auto-fetch OK: grid=${r.puzzle.grid.join("")} words=${r.puzzle.required.length}`;
  } catch (e) { if (context === S.context) $("adminMsg").textContent = `auto-fetch failed: ${e.message} — paste manually below`; }
};
$("adminSave").onclick = async () => {
  const context = S.context;
  const grid = $("adminGrid").value.trim().toUpperCase().split("").map(c => c === "." ? "" : c);
  const required = $("adminRequired").value.split(/[,\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
  const bonus = $("adminBonus").value.split(/[,\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
  try {
    await api("/api/admin/puzzles", { method: "POST", body: JSON.stringify({ date: S.date || new Date().toISOString().slice(0, 10), grid, required, bonus, mode: S.mode }) });
    if (context !== S.context) return;
    $("adminMsg").textContent = "saved ✓ for the selected mode";
  } catch (e) { if (context === S.context) $("adminMsg").textContent = e.message; }
};

// Mode selection shares room profiles but keeps each mode's daily progress.
function modeLabel() { return S.mode === 'regular' ? 'Regular' : 'Express'; }
function gameLabel() { return S.mode === 'regular' ? 'Squaredle' : 'Squaredle Express'; }
function paintMode() {
  $('modeExpress').setAttribute('aria-pressed', String(S.mode === 'express'));
  $('modeRegular').setAttribute('aria-pressed', String(S.mode === 'regular'));
  $('appTitle').textContent = S.mode === 'regular' ? 'Squaredle' : '⚡ Squaredle Express Racing';
  document.title = $('appTitle').textContent;
  $('joinHeading').textContent = `Join today’s ${modeLabel()} ${S.mode === 'regular' ? 'puzzle' : 'race'}`;
  $('joinBtn').textContent = S.mode === 'regular' ? 'Open puzzle' : 'Join race';
  $('joinInstructions').textContent = S.mode === 'regular'
    ? 'Same room code = same group. Play immediately; only time with the puzzle open counts. The fastest completion earns the daily crown.'
    : 'Same room code = same group. Everyone must press Ready — then we count down and reveal together.';
  $('sourceInstructions').textContent = `Puzzle source: official ${gameLabel()} (auto-fetched daily).`;
  $('resultsHeading').textContent = `${modeLabel()} results`;
  $('adminHeading').textContent = `Admin: today’s ${modeLabel()} puzzle`;
}
async function switchMode(mode) {
  if (mode === S.mode) return;
  const context = ++S.context;
  disconnect();
  stopWatching();
  S.mode = mode;
  store.set('mode', mode);
  const url = new URL(location.href);
  url.searchParams.set('mode', mode);
  history.replaceState(null, '', url);
  S.raceId = '';
  S.loadingToday = false;
  S.editingRoom = false;
  dragging = false; dragPointerId = null;
  defLookupId++;
  $('defModal').classList.add('hidden');
  $('kingBanner').classList.add('hidden');
  $('dailyPuzzleNote').classList.add('hidden');
  paintMode();
  show('joinView');
  if (!S.nickname || !S.playerId) return;
  $('dailyPuzzleNote').textContent = 'Loading today’s puzzle…';
  $('dailyPuzzleNote').classList.remove('hidden');
  try {
    const j = await api('/api/rooms/join', {
      method: 'POST', body: JSON.stringify({ roomCode: S.roomCode, nickname: S.nickname, mode }),
    });
    if (context !== S.context) return;
    useJoinedRace(j);
    connect();
    await sync();
    if (context === S.context) void refreshKing();
  } catch (e) {
    if (context !== S.context) return;
    $('dailyPuzzleNote').textContent = e.message;
  }
}
$('modeExpress').onclick = () => switchMode('express');
$('modeRegular').onclick = () => switchMode('regular');
const q = new URLSearchParams(location.search);
if (q.has('mode')) { S.mode = validMode(q.get('mode')); store.set('mode', S.mode); }
if (q.get('room')) { S.roomCode = q.get('room').trim().toUpperCase().slice(0,12); $('roomCode').value = S.roomCode; }
const initialRoomUser = savedRooms()[S.roomCode];
if (initialRoomUser) {
  S.nickname = initialRoomUser.nickname || S.nickname;
  S.playerId = initialRoomUser.playerId || '';
  S.token = initialRoomUser.token || '';
  S.raceId = initialRoomUser.raceIds?.[S.mode] || (S.mode === 'express' ? initialRoomUser.raceId || '' : '');
} else if (S.roomCode !== store.get('roomCode')) {
  S.playerId = '';
} else if (S.mode === 'express') {
  S.raceId = store.get('raceId') || '';
}
$('nickname').value = S.nickname;
paintMode();
(async function resume() {
  if (!S.playerId || !S.nickname) return;
  const context = S.context;
  $('changeRoomBtn').classList.remove('hidden');
  try {
    if (!S.raceId || !S.token) {
      const j = await api('/api/rooms/join', { method:'POST', body:JSON.stringify({roomCode:S.roomCode, nickname:S.nickname, mode:S.mode}) });
      if (context !== S.context) return;
      useJoinedRace(j);
    } else saveRoomUser(S.roomCode);
    if (context !== S.context) return;
    connect();
    await sync();
    if (context === S.context) await refreshKing();
  } catch (e) {
    if (context === S.context) {
      $('dailyPuzzleNote').textContent = e.message;
      $('dailyPuzzleNote').classList.remove('hidden');
    }
  }
})();
