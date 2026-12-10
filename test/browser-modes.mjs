// Run with Node 24 and Chrome installed. Uses only the existing ws dependency.
// All servers, profiles, screenshots and databases are isolated under /tmp.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { puzzleDateAt } from '../src/calendar.js';

// Chrome 134 can stall when switching device emulation between contexts.
// Give each viewport its own Chrome process and storage profile.
if (!process.env.BROWSER_VIEWPORT) {
  for (const viewport of ['desktop','phone']) {
    await new Promise((resolve,reject) => {
      const child = spawn(process.execPath,[new URL(import.meta.url).pathname], {
        env:{...process.env,BROWSER_VIEWPORT:viewport},stdio:'inherit',
      });
      child.once('error',reject);
      child.once('exit',code=>code===0 ? resolve() : reject(new Error(`${viewport} browser checks failed (${code})`)));
    });
  }
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(),'squaredle-browser-modes-'));
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const processes = [];
const launch = (cmd,args,env=process.env) => {
  const p = spawn(cmd,args,{env,stdio:['ignore','pipe','pipe']});
  p.logs = '';
  for (const stream of [p.stdout,p.stderr]) stream.on('data',b=>p.logs+=b);
  processes.push(p); return p;
};
async function until(fn,message) {
  for (let i=0;i<100;i++) { const value=await fn(); if(value) return value; await pause(100); }
  throw new Error(message);
}
let ws;
try {
  const server = launch(process.execPath,['src/server.js'],{...process.env,PORT:'0',DB_PATH:join(dir,'db.sqlite3'),NO_FETCH:'1'});
  const port = await until(()=>server.logs.match(/http:\/\/localhost:(\d+)/)?.[1], 'Server failed: '+server.logs);
  const base = `http://127.0.0.1:${port}`;
  const api = async (path,body) => {
    const r=await fetch(base+path,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});
    const j=await r.json(); assert(r.ok,JSON.stringify(j)); return j;
  };
  await api('/api/admin/puzzles',{date:puzzleDateAt(),mode:'regular',grid:['A','B','C','D','H','G','F','E','I','J','K','L','P','O','N',''],required:['ABCD','ABCDE','ABCDEF','ABCDEFG','ABCDEFGHIJKL'],bonus:['DCBA']});
  const chrome = launch(process.env.CHROME_PATH || '/opt/google/chrome/chrome',[
    '--headless=new','--disable-extensions','--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-first-run','--no-default-browser-check',
    '--remote-debugging-port=0',`--user-data-dir=${join(dir,'chrome')}`,'about:blank',
  ]);
  const endpoint = await until(()=>chrome.logs.match(/DevTools listening on (ws:\/\/[^\s]+)/)?.[1], 'Chrome failed: '+chrome.logs);
  ws = new WebSocket(endpoint);
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  let seq=0;
  const pending=new Map(),errors=[];
  ws.on('message',data=>{
    const m=JSON.parse(data);
    if(m.id) { const p=pending.get(m.id); pending.delete(m.id); if(!p) return; clearTimeout(p.timer); if(m.error) p.reject(new Error(JSON.stringify(m.error))); else p.resolve(m.result); }
    if(m.method==='Page.javascriptDialogOpening') { console.log('Unexpected dialog:',m.params.message); ws.send(JSON.stringify({id:++seq,sessionId:m.sessionId,method:'Page.handleJavaScriptDialog',params:{accept:false}})); }
    if(m.method==='Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text+': '+m.params.exceptionDetails.exception?.description);
  });
  const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
    const id=++seq; const timer=setTimeout(()=>{pending.delete(id);reject(new Error(`CDP timeout: ${method}`));},15000); pending.set(id,{resolve,reject,timer}); ws.send(JSON.stringify({id,method,params,sessionId}));
  });
  for (const [name,width,height,mobile] of [['desktop',1280,1000,false],['phone',390,844,true]].filter(([name])=>!process.env.BROWSER_VIEWPORT || process.env.BROWSER_VIEWPORT===name)) {
    console.log(`${name}: starting browser checks`);
    const {browserContextId}=await send('Target.createBrowserContext');
    const {targetId}=await send('Target.createTarget',{url:'about:blank',browserContextId});
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    const cdp=(method,params)=>send(method,params,sessionId);
    const evaluate=async expression=>{
      const r=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true}).catch(e=>{throw new Error(`${e.message}: ${expression}`);});
      if(r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result.value;
    };
    const click=id=>evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
    const visible=id=>evaluate(`!!document.getElementById(${JSON.stringify(id)}) && !document.getElementById(${JSON.stringify(id)}).classList.contains('hidden')`);
    const waitVisible=id=>until(()=>visible(id),`${name}: ${id} not visible`);
    await cdp('Runtime.enable'); await cdp('Page.enable');
    await cdp('Page.addScriptToEvaluateOnNewDocument',{source:`window.rankSockets=[];
      window.WebSocket=class extends WebSocket {
        constructor(...args) { super(...args); window.rankSockets.push(this); }
      };`});
    await cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile});
    await cdp('Emulation.setTouchEmulationEnabled',{enabled:mobile});
    await cdp('Page.navigate',{url:base});
    await until(()=>evaluate("!!document.getElementById('modeExpress')?.onclick"),'App did not initialize');
    await evaluate('localStorage.clear()');
    await cdp('Page.navigate',{url:base});
    await until(()=>evaluate("!!document.getElementById('modeExpress')?.onclick"),'App did not initialize');
    assert.equal(await evaluate("document.getElementById('modeExpress').getAttribute('aria-pressed')"),'true');
    const room=`BR${name.toUpperCase()}`;
    await evaluate(`document.getElementById('roomCode').value=${JSON.stringify(room)};document.getElementById('nickname').value='Anna';document.getElementById('joinBtn').click()`);
    await waitVisible('lobbyView');
    const initial=JSON.parse(await evaluate("localStorage.getItem('roomUsers')"))[room];
    assert(initial.raceIds.express);
    assert.equal(await evaluate("document.querySelectorAll('#playerList .removePlayer').length"),0,'Self-removal offered');
    const readyPeer = await api('/api/rooms/join',{roomCode:room,nickname:'Ready peer'});
    await api(`/api/races/${readyPeer.raceId}/ready`,{playerId:readyPeer.playerId,ready:true});
    const waitingPeer = await api('/api/rooms/join',{roomCode:room,nickname:'Waiting <guest> & "x"'});
    await until(()=>evaluate("document.querySelectorAll('#playerList .removePlayer').length === 1"),'Unready player has no remove control');
    assert.equal(await evaluate("document.querySelector('#playerList .removePlayer').getAttribute('aria-label')"),'Remove Waiting <guest> & "x" from lobby');
    assert.equal(await evaluate("document.querySelectorAll('#playerList guest').length"),0,'Nickname rendered as HTML');
    await click('readyBtn');
    await until(()=>evaluate("document.getElementById('readyBtn').textContent === 'Not ready'"),'Ready state did not update');
    assert.equal(await visible('startBtn'),false,'Unready player must block start');
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'),true,'Lobby overflow');
    const lobbyShot=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
    writeFileSync(join(dir,`${name}-lobby.png`),Buffer.from(lobbyShot.data,'base64'));
    // A failed request stays visible and can be retried.
    await evaluate("window.lobbyOriginalFetch=window.fetch;window.fetch=(...args)=>String(args[0]).endsWith('/remove')?Promise.resolve(new Response(JSON.stringify({error:'Temporary removal failure'}),{status:503,headers:{'content-type':'application/json'}})):window.lobbyOriginalFetch(...args);document.querySelector('#playerList .removePlayer').click()");
    await until(()=>evaluate("document.getElementById('lobbyError').textContent.includes('Temporary removal failure') && !document.querySelector('#playerList .removePlayer').disabled"),'Removal failure was silent');
    await evaluate("window.fetch=window.lobbyOriginalFetch;document.querySelector('#playerList .removePlayer').click()");
    await until(()=>evaluate("document.querySelectorAll('#playerList li').length === 2"),'Removed player still in lobby');
    await waitVisible('startBtn');
    assert(!(await api(`/api/races/${waitingPeer.raceId}?playerId=${waitingPeer.playerId}`)).players.some(p=>p.playerId===waitingPeer.playerId));
    // A removed open tab must stop polling and stay out after reload.
    await click('readyBtn');
    await until(()=>evaluate("document.getElementById('readyBtn').textContent === \"I'm Ready\""),'Could not unready');
    await api(`/api/races/${readyPeer.raceId}/remove`,{playerId:readyPeer.playerId,token:readyPeer.token,targetId:initial.playerId});
    await waitVisible('joinView');
    assert.match(await evaluate("document.getElementById('dailyPuzzleNote').textContent"),/removed from the lobby/);
    await cdp('Page.reload');
    await until(()=>evaluate("document.getElementById('dailyPuzzleNote')?.textContent.includes('removed from the lobby')"),'Reload silently rejoined removed player');
    assert.equal((await api(`/api/races/${readyPeer.raceId}?playerId=${initial.playerId}`)).players.length,1);
    await click('joinBtn');
    await waitVisible('lobbyView');
    assert.equal((await api(`/api/races/${readyPeer.raceId}?playerId=${initial.playerId}`)).myReady,false);
    console.log(`${name}: remove controls, errors, live removal, reload and explicit rejoin passed`);
    await click('modeRegular');
    await waitVisible('raceView');
    console.log(`${name}: joined Regular`);
    // A dropped live connection must not freeze the leaderboard until reload.
    await until(()=>evaluate("window.rankSockets.at(-1)?.readyState === WebSocket.OPEN"),'Live socket did not open');
    await evaluate(`window.rankOriginalWebSocket=window.WebSocket;window.rankReconnects=0;
      window.WebSocket=class extends window.rankOriginalWebSocket {
        constructor(...args) {
          super(...args); window.rankReconnects++;
          this.addEventListener('message',event=>event.stopImmediatePropagation());
          this.addEventListener('open',()=>this.close());
        }
      }; window.rankSockets.at(-1).close();`);
    const dora = await api('/api/rooms/join',{roomCode:room,nickname:'Dora',mode:'regular'});
    await until(()=>evaluate("document.querySelectorAll('#liveRank .chip').length === 2"),'Polling did not add late joiner to live rank');
    await api(`/api/races/${dora.raceId}/words`,{playerId:dora.playerId,word:'ABCDE'});
    await until(()=>evaluate("document.querySelector('#liveRank .chip')?.textContent.includes('DO')"),'Polling did not refresh rank order');
    await until(()=>evaluate('window.rankReconnects > 0'),'Dropped live socket was not retried');
    await evaluate('window.WebSocket=window.rankOriginalWebSocket');
    await until(()=>evaluate("window.rankSockets.at(-1)?.readyState === WebSocket.OPEN && document.getElementById('connDot').classList.contains('on')"),'Live socket did not reconnect');
    await api('/api/rooms/join',{roomCode:room,nickname:'Erin',mode:'regular'});
    await until(()=>evaluate("document.querySelectorAll('#liveRank .chip').length === 3"),'Reconnected rank missed a late joiner');
    console.log(`${name}: late joiners, offline rank order, polling and socket reconnection passed`);
    assert.equal(await visible('countdownOverlay'),false);
    assert.equal(await evaluate("document.querySelectorAll('#board .cell').length"),16);
    assert.equal(await evaluate("document.querySelectorAll('#board .cell.blank').length"),1);
    assert.equal(await evaluate("document.querySelector('#board .cell.blank').disabled"),true);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'),true,'Horizontal overflow');
    // Real pointer gestures on the 4x4 board, with its blank cell retained.
    await evaluate("document.getElementById('board').scrollIntoView({block:'center'})");
    const centers=await evaluate("[...document.querySelectorAll('#board .cell')].slice(0,4).map(el=>{const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})");
    console.log(`${name}: dragging on the board`);
    if(mobile) {
      await cdp('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[centers[0]]});
      for(const point of centers.slice(1)) await cdp('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[point]});
      await cdp('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    } else {
      await cdp('Input.dispatchMouseEvent',{type:'mousePressed',...centers[0],button:'left',buttons:1,clickCount:1});
      for(const point of centers.slice(1)) await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',...point,button:'left',buttons:1});
      await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',...centers[3],button:'left',buttons:0,clickCount:1});
    }
    await until(()=>evaluate("document.getElementById('foundCount').textContent==='1'"),'Drag did not find ABCD');
    console.log(`${name}: drag accepted`);
    const regular=JSON.parse(await evaluate("localStorage.getItem('roomUsers')"))[room];
    const regRace=regular.raceIds.regular;
    const started=(await api(`/api/races/${regRace}?playerId=${regular.playerId}`)).myStartedAt;
    const elapsed = async () => (await api(`/api/races/${regRace}?playerId=${regular.playerId}`)).myElapsedMs;
    await until(async()=>await elapsed() > 0,'Visible Regular screen did not start timing');
    const beforePlaying = await elapsed();
    await pause(180);
    assert(await elapsed() >= beforePlaying + 130,'Visible play time did not advance');
    // Switching to another browser tab exercises real visibilitychange events.
    const {targetId:otherTab}=await send('Target.createTarget',{url:'about:blank',browserContextId});
    await send('Target.activateTarget',{targetId:otherTab});
    await until(()=>evaluate('document.hidden'),'Other tab did not hide the game');
    await pause(150); // Let the closing beacon reach the local server.
    const hiddenTime = await elapsed();
    await pause(220);
    assert.equal(await elapsed(),hiddenTime,'Hidden tab counted time');
    await send('Target.activateTarget',{targetId});
    await send('Target.closeTarget',{targetId:otherTab});
    await until(()=>evaluate('!document.hidden'),'Returning did not show the game');
    await pause(180);
    assert(await elapsed() >= hiddenTime + 130,'Returning lost or failed to resume play time');
    await click('modeExpress'); await waitVisible('lobbyView');
    await pause(150);
    const expressTime = await elapsed();
    await pause(220);
    assert.equal(await elapsed(),expressTime,'Express screen counted Regular time');
    await click('modeRegular'); await waitVisible('raceView');
    assert.equal(await evaluate("document.getElementById('foundCount').textContent"),'1');
    assert.equal((await api(`/api/races/${regRace}?playerId=${regular.playerId}`)).myStartedAt,started);
    await click('changeRoomBtn'); await waitVisible('joinView');
    await pause(150);
    const roomFormTime = await elapsed();
    await pause(220);
    assert.equal(await elapsed(),roomFormTime,'Room form counted Regular time');
    await click('joinBtn'); await waitVisible('raceView');
    // Navigating away sends pagehide, and reloading preserves accumulated time.
    await cdp('Page.navigate',{url:'about:blank'});
    await pause(150);
    const closedTime = await elapsed();
    await pause(220);
    assert.equal(await elapsed(),closedTime,'Closed puzzle page counted time');
    await cdp('Page.navigate',{url:base}); await waitVisible('raceView');
    await pause(180);
    assert(await elapsed() >= closedTime + 130,'Reload reset or failed to resume play time');
    console.log(`${name}: switching/resuming passed`);
    // Race a slow Regular join response against newer Express/Regular choices.
    await evaluate(`window.originalFetch=window.fetch;window.fetch=async (...args)=>{if(args[0]==='/api/rooms/join' && JSON.parse(args[1]?.body||'{}').mode==='regular') await new Promise(r=>setTimeout(r,350)); return window.originalFetch(...args)}; document.getElementById('modeExpress').click();`);
    await waitVisible('lobbyView');
    await evaluate("document.getElementById('modeRegular').click();document.getElementById('modeExpress').click()");
    await waitVisible('lobbyView'); await pause(500);
    assert.equal(await evaluate("document.getElementById('modeExpress').getAttribute('aria-pressed')"),'true');
    assert.equal(await visible('raceView'),false);
    await evaluate('window.fetch=window.originalFetch');
    await click('modeRegular'); await waitVisible('raceView');
    console.log(`${name}: checking reload`);
    await cdp('Page.navigate',{url:base});
    await waitVisible('raceView');
    assert.equal(await evaluate("document.getElementById('modeRegular').getAttribute('aria-pressed')"),'true');
    assert.equal(await evaluate("document.getElementById('foundCount').textContent"),'1');
    console.log(`${name}: checking results`);
    const bob = await api('/api/rooms/join', {roomCode:room,nickname:'Bob',mode:'regular'});
    const carol = await api('/api/rooms/join', {roomCode:room,nickname:'Carol',mode:'regular'});
    assert.equal(await visible('watchPlayers'),false,'Racing players cannot watch');
    // Finish Regular, then check separate results/crown and mode-aware share URL.
    for(const word of ['ABCDE','ABCDEF','ABCDEFG','ABCDEFGHIJKL']) await api(`/api/races/${regRace}/words`,{playerId:regular.playerId,word});
    await waitVisible('resultsView');
    assert.match(await evaluate("document.getElementById('shareCard').textContent"),/mode=regular/);
    assert.match(await evaluate("document.getElementById('kingBanner').textContent"),/Regular/);
    const shot=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
    writeFileSync(join(dir,`${name}-results.png`),Buffer.from(shot.data,'base64'));
    await click('modeExpress'); await waitVisible('lobbyView');
    assert.equal(await visible('kingBanner'),false);
    // Restore a legacy browser session without a mode key or raceIds map.
    await evaluate(`localStorage.removeItem('mode');localStorage.setItem('roomUsers',JSON.stringify({[${JSON.stringify(room)}]:{nickname:'Anna',playerId:${JSON.stringify(regular.playerId)},raceId:${JSON.stringify(initial.raceIds.express)}}}));`);
    await cdp('Page.navigate',{url:base});
    await waitVisible('lobbyView');
    assert.equal(await evaluate("document.getElementById('modeExpress').getAttribute('aria-pressed')"),'true');
    assert.equal(JSON.parse(await evaluate("localStorage.getItem('roomUsers')"))[room].raceIds.express,initial.raceIds.express);
    await click('modeRegular'); await waitVisible('resultsView');
    await click('reviewPuzzleBtn'); await waitVisible('raceView');
    await evaluate("document.getElementById('board').scrollIntoView({block:'center'})");
    const boardShot=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
    writeFileSync(join(dir,`${name}-board.png`),Buffer.from(boardShot.data,'base64'));
    await click('backToResultsBtn'); await waitVisible('resultsView');
    console.log(`${name}: checking spectator view`);
    await waitVisible('watchPlayers');
    await evaluate(`document.getElementById('watchPlayer').value=${JSON.stringify(bob.playerId)}`);
    await click('watchBtn'); await waitVisible('watchingControls');
    await until(()=>evaluate("document.getElementById('foundCount').textContent==='0'"),'Did not load Bob’s board');
    const submitBob = (word,path) => api(`/api/races/${regRace}/words`,{playerId:bob.playerId,word,path});
    await submitBob('ABCD',[0,1,2,3]);
    await until(()=>evaluate("document.getElementById('wordText').textContent==='ABCD' && document.getElementById('msg').textContent.includes('+5 points')"),'Accepted guess not mirrored');
    await submitBob('ABGH',[0,1,5,4]);
    await until(()=>evaluate("document.getElementById('wordText').textContent==='ABGH' && document.getElementById('msg').textContent==='Not in word list'"),'Rejected guess not mirrored');
    assert.deepEqual(await evaluate("[...document.querySelectorAll('#board .sel')].map(c=>Number(c.dataset.i))"),[0,1,4,5]);
    assert.equal(await evaluate("document.querySelectorAll('#dragSvg circle').length"),4);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'),true,'Spectator horizontal overflow');
    await evaluate("document.getElementById('board').scrollIntoView({block:'center'})");
    const spectatorShot=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
    writeFileSync(join(dir,`${name}-spectator.png`),Buffer.from(spectatorShot.data,'base64'));
    // Spectator swipes cannot submit guesses or replace the observed path.
    await evaluate("{const cell=document.querySelector('#board .cell');const r=cell.getBoundingClientRect();cell.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:r.x+r.width/2,clientY:r.y+r.height/2,pointerId:1}));document.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1}));}");
    await evaluate("document.dispatchEvent(new PointerEvent('pointercancel',{bubbles:true,pointerId:2}))");
    assert.equal(await evaluate("document.getElementById('wordText').textContent"),'ABGH');
    assert.equal(await evaluate("document.querySelectorAll('#dragSvg circle').length"),4,'Scrolling cleared the observed path');
    // Polling catches rejected attempts when the websocket is unavailable.
    await evaluate(`window.originalWSSend=WebSocket.prototype.send;WebSocket.prototype.send=function(){this.close()};document.getElementById('watchTarget').value=${JSON.stringify(carol.playerId)};document.getElementById('watchTarget').dispatchEvent(new Event('change'));WebSocket.prototype.send=window.originalWSSend`);
    await until(()=>evaluate("document.getElementById('wordText').textContent===''"),'Previous player’s word remained');
    await api(`/api/races/${regRace}/words`,{playerId:carol.playerId,word:'DCBA',path:[3,2,1,0]});
    await until(()=>evaluate("document.getElementById('wordText').textContent==='DCBA' && document.getElementById('msg').textContent.includes('Bonus word')"),'Polling did not mirror bonus');
    await evaluate(`document.getElementById('watchTarget').value=${JSON.stringify(bob.playerId)};document.getElementById('watchTarget').dispatchEvent(new Event('change'))`);
    await until(()=>evaluate("document.getElementById('wordText').textContent==='ABGH'"),'Switching back did not load latest attempt');
    for(const word of ['ABCDE','ABCDEF','ABCDEFG','ABCDEFGHIJKL']) await submitBob(word);
    await until(()=>evaluate("document.getElementById('watchStatus').textContent.includes('Bob finished!')"),'Target finish not shown');
    await until(()=>evaluate("document.getElementById('wordText').textContent==='ABCDEFGHIJKL'"),'Final guess lost');
    const myReplay = await (await fetch(`${base}/api/races/${regRace}/spectate?playerId=${bob.playerId}&targetId=${regular.playerId}&after=0`,{headers:{Authorization:`Bearer ${bob.token}`}})).json();
    assert.deepEqual(myReplay.attempts[0].path,[0,1,2,3],'Real pointer gesture did not send its path');
    assert.equal(await visible('raceView'),true);
    await click('backToResultsBtn'); await waitVisible('resultsView');
    await click('reviewPuzzleBtn'); await waitVisible('raceView');
    assert.equal(await evaluate("document.getElementById('foundCount').textContent"),'5','Own progress not restored');
    await click('backToResultsBtn'); await waitVisible('resultsView');
    console.log(`${name}: spectator guesses, paths, switching, polling and finish passed`);
    // Embedded browsers can suppress window.confirm. Giving up must use the
    // in-page dialog, preserve progress on cancel, and allow retry on failure.
    await click('changeRoomBtn'); await waitVisible('joinView');
    const giveUpRoom = `QUIT${name.toUpperCase()}`;
    await evaluate(`document.getElementById('roomCode').value=${JSON.stringify(giveUpRoom)};document.getElementById('nickname').value='Quit test';window.confirm=()=>{throw new Error('Native confirm must not be used')};`);
    await click('joinBtn'); await waitVisible('raceView');
    const quitter = JSON.parse(await evaluate("localStorage.getItem('roomUsers')"))[giveUpRoom];
    const playingPeer = await api('/api/rooms/join',{roomCode:giveUpRoom,nickname:'Still racing',mode:'regular'});
    await click('giveUpBtn');
    assert.equal(await evaluate("document.getElementById('giveUpDialog').open"),true);
    assert.equal(await evaluate('document.activeElement.id'),'giveUpCancel');
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'),true,'Give-up dialog overflow');
    await click('giveUpCancel');
    assert.equal(await evaluate("document.getElementById('giveUpDialog').open"),false);
    assert.equal((await api(`/api/races/${quitter.raceIds.regular}?playerId=${quitter.playerId}`)).myFinished,false);
    await click('giveUpBtn');
    await cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await cdp('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    assert.equal(await evaluate("document.getElementById('giveUpDialog').open"),false);
    await click('giveUpBtn');
    await evaluate("window.giveUpOriginalFetch=window.fetch;window.fetch=(...args)=>String(args[0]).endsWith('/giveup')?Promise.resolve(new Response(JSON.stringify({error:'Temporary failure'}),{status:503,headers:{'content-type':'application/json'}})):window.giveUpOriginalFetch(...args)");
    await click('giveUpConfirm');
    await until(()=>evaluate("document.getElementById('giveUpError').textContent.includes('Temporary failure')"),'Give-up failure was silent');
    assert.equal(await evaluate("document.getElementById('giveUpDialog').open && !document.getElementById('giveUpConfirm').disabled"),true);
    await evaluate("window.giveUpRequests=0;window.fetch=(...args)=>{if(String(args[0]).endsWith('/giveup'))window.giveUpRequests++;return window.giveUpOriginalFetch(...args)};document.getElementById('giveUpConfirm').click();document.getElementById('giveUpConfirm').click()");
    await waitVisible('resultsView');
    assert.equal(await evaluate('window.giveUpRequests'),1,'Duplicate give-up request');
    assert.equal(await evaluate("document.getElementById('giveUpDialog').open"),false);
    assert((await api(`/api/races/${quitter.raceIds.regular}?playerId=${quitter.playerId}`)).myFinished);
    await waitVisible('watchPlayers');
    assert.equal(await evaluate("document.getElementById('watchPlayer').value"),playingPeer.playerId);
    await evaluate('window.fetch=window.giveUpOriginalFetch');
    console.log(`${name}: give-up confirmation, cancel, Escape, retry and results passed`);
    await send('Target.disposeBrowserContext',{browserContextId});
    console.log(`${name}: default Express, immediate Regular, pointer drag, resume, stats/crown, stale-response isolation and legacy storage passed`);
  }
  assert.deepEqual(errors,[]);
  console.log(`Browser checks passed. Screenshots: ${dir}`);
} finally {
  ws?.close();
  for(const p of processes.reverse()) {
    if(p.exitCode===null && p.signalCode===null) { const stopped=new Promise(r=>p.once('exit',r));p.kill();await Promise.race([stopped,pause(2000)]); if(p.exitCode===null && p.signalCode===null) {p.kill('SIGKILL');await stopped;} }
  }
  // Keep screenshots for inspection; remove databases and browser profiles.
  for(const name of ['chrome','db.sqlite3','db.sqlite3-wal','db.sqlite3-shm']) rmSync(join(dir,name),{recursive:true,force:true});
}
