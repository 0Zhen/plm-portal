// PLM Portal：外觀是 PLM 系統，裡面是「誰是臥底」。
// 對照：專案料號＝房號、指派零件描述＝你的詞、ECN＝一輪、簽核駁回＝投票、成員停用＝出局。
import { firebaseConfig } from './firebase-config.js';
import { deal, tally, winner, newRoomCode, defaultUndercoverCount, MIN_PLAYERS } from './game.js';

// 網址加 ?demo=1 可強制使用本機示範模式（測試用，不碰正式資料庫）
const forceDemo = new URLSearchParams(location.search).has('demo');
const store = firebaseConfig.apiKey && !forceDemo
  ? await import('./store-firebase.js')
  : await import('./store-local.js');

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ecn = (n) => `ECN-${String(n).padStart(3, '0')}`;
const STATUS_TEXT = { lobby: '草稿', describe: '設計審查中', vote: '簽核中', end: '已結案' };

const state = {
  uid: null, code: null, room: null, players: [], secret: null,
  revealed: false, unsub: [], tallying: null, busy: false,
};

function saveLocal(k, v) { try { localStorage.setItem('plm:' + k, v); } catch { /* 無痕模式 */ } }
function loadLocal(k) { try { return localStorage.getItem('plm:' + k) || ''; } catch { return ''; } }

// ---------------- 進出房間 ----------------
function leave() {
  state.unsub.forEach((u) => u());
  Object.assign(state, { code: null, room: null, players: [], secret: null, unsub: [], revealed: false });
  saveLocal('room', '');
  history.replaceState(null, '', location.pathname + location.search);
  render();
}

function enter(code) {
  state.unsub.forEach((u) => u());
  state.code = code;
  saveLocal('room', code);
  history.replaceState(null, '', `${location.search}#PRJ-${code}`);
  state.unsub = [
    store.watchRoom(code, (r, err) => {
      if (err) {
        console.error(err);
        $('#main').innerHTML = `<div class="notice warn">系統錯誤：${esc(err.code || err.message)}。請確認資料庫安全規則已發布。</div>`;
        return;
      }
      if (!r) { toast(`查無專案 PRJ-${code}`); queueMicrotask(leave); return; } // 專案不存在（例如以前在本機示範模式開的）
      state.room = r; render(); hostAutomation();
    }),
    store.watchPlayers(code, (ps) => {
      state.players = ps.sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
      render(); hostAutomation();
    }),
    store.watchSecret(code, state.uid, (s) => { state.secret = s; render(); }),
  ];
}

async function createProject(name) {
  let code;
  for (let i = 0; i < 5; i++) { code = newRoomCode(); if (!(await store.getRoom(code))) break; }
  await store.createRoom(code, {
    host: state.uid, status: 'lobby', round: 0, voteId: 0, undercoverCount: 1,
    lastOut: null, tie: [], result: null, log: [], createdAt: Date.now(),
  });
  await store.setPlayer(code, state.uid, { name, joinedAt: Date.now(), alive: true, vote: null, voteRound: 0 });
  enter(code);
}

async function openProject(code, name) {
  const room = await store.getRoom(code);
  if (!room) return toast(`查無專案 PRJ-${code}`);
  const me = await store.getPlayer(code, state.uid);
  if (me) await store.setPlayer(code, state.uid, { name });           // 原本的成員回來：只更新名字
  else if (room.status === 'lobby') {
    await store.setPlayer(code, state.uid, { name, joinedAt: Date.now(), alive: true, vote: null, voteRound: 0 });
  } else toast('專案已在審查中，您以檢視者身分開啟');
  enter(code);
}

// ---------------- 主持人動作 ----------------
const isHost = () => state.room && state.room.host === state.uid;
const alivePlayers = () => state.players.filter((p) => p.alive !== false);
const nameOf = (uid) => (state.players.find((p) => p.uid === uid) || {}).name || '（未知）';

function logLine(text) {
  const log = (state.room.log || []).slice(-30);
  log.push({ t: Date.now(), text });
  return log;
}

async function hostDeal() {
  const uids = state.players.map((p) => p.uid);
  if (uids.length < MIN_PLAYERS) return toast(`至少要 ${MIN_PLAYERS} 位成員才能發布`);
  const k = state.room.undercoverCount || 1;
  const d = deal(uids, k);
  await store.setHostData(state.code, d);
  for (const uid of uids) {
    await store.setSecret(state.code, uid, { word: d.roles[uid] === 'undercover' ? d.undercover : d.civilian });
    await store.setPlayer(state.code, uid, { alive: true, vote: null, voteRound: 0 });
  }
  await store.updateRoom(state.code, {
    status: 'describe', round: 1, voteId: 0, lastOut: null, tie: [], result: null, roundStartedAt: Date.now(),
    log: logLine(`${ecn(1)} 已發布，${uids.length} 位成員進行設計審查`),
  });
}

async function hostStartVote() {
  const voteId = (state.room.voteId || 0) + 1;
  await store.updateRoom(state.code, {
    status: 'vote', voteId,
    log: logLine(`${ecn(state.room.round)} 送出簽核`),
  });
}

// 主持人的瀏覽器負責：全部人都簽核後自動計票、判定勝負
async function hostAutomation() {
  const r = state.room;
  if (!isHost() || !r || r.status !== 'vote') return;
  const alive = alivePlayers();
  const voted = alive.filter((p) => p.voteRound === r.voteId && p.vote);
  if (voted.length < alive.length || state.tallying === r.voteId) return;
  state.tallying = r.voteId;

  const votes = Object.fromEntries(voted.map((p) => [p.uid, p.vote]));
  const res = tally(votes, alive.map((p) => p.uid));
  if (!res.out) {
    await store.updateRoom(state.code, {
      status: 'describe', round: r.round + 1, lastOut: null, tie: res.tie.map(nameOf), roundStartedAt: Date.now(),
      log: logLine(`${ecn(r.round)} 平票（${res.tie.map(nameOf).join('、')}），無成員停用`),
    });
    return;
  }
  await store.setPlayer(state.code, res.out, { alive: false });
  const hd = await store.getHostData(state.code);
  const stillAlive = alive.filter((p) => p.uid !== res.out).map((p) => p.uid);
  const w = winner(hd.roles, stillAlive);
  const outName = nameOf(res.out);
  if (w) {
    await store.updateRoom(state.code, {
      status: 'end', lastOut: { uid: res.out, name: outName }, tie: [],
      result: {
        winner: w, civilian: hd.civilian, undercover: hd.undercover,
        undercovers: Object.keys(hd.roles).filter((u) => hd.roles[u] === 'undercover').map(nameOf),
      },
      log: logLine(`${ecn(r.round)} 駁回 ${outName}（${res.counts[res.out]} 票），專案結案`),
    });
  } else {
    await store.updateRoom(state.code, {
      status: 'describe', round: r.round + 1, lastOut: { uid: res.out, name: outName }, tie: [], roundStartedAt: Date.now(),
      log: logLine(`${ecn(r.round)} 駁回 ${outName}（${res.counts[res.out]} 票），帳號已停用`),
    });
  }
}

async function hostReset() {
  for (const p of state.players) await store.setPlayer(state.code, p.uid, { alive: true, vote: null, voteRound: 0 });
  await store.updateRoom(state.code, {
    status: 'lobby', round: 0, lastOut: null, tie: [], result: null,
    log: logLine('專案重新開立，等待成員加入'),
  });
}

async function castVote(target) {
  await store.setPlayer(state.code, state.uid, { vote: target, voteRound: state.room.voteId, votedAt: Date.now() });
}

// ---------------- 畫面 ----------------
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

function render() {
  $('#mode-badge').hidden = store.mode !== 'local';
  if (!state.code) return renderHome();
  if (!state.room) { $('#main').innerHTML = '<div class="card">載入中…</div>'; return; }
  renderProject();
}

const fmtTime = (t) => {
  if (!t) return '';
  const d = new Date(t), z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${z(d.getMonth() + 1)}/${z(d.getDate())}, ${z(d.getHours())}:${z(d.getMinutes())} TST`;
};
const ICON = {
  role: '<span class="ico ico-role" aria-hidden="true"></span>',
  user: '<span class="ico ico-user" aria-hidden="true"></span>',
  task: '<span class="ico ico-task" aria-hidden="true"></span>',
  doc: '<span class="ico ico-doc" aria-hidden="true"></span>',
};
const TOOLBAR = `<div class="toolbar">
  <span class="tb"></span><span class="tb tb-del"></span><span class="tb"></span><span class="tb"></span><span class="tb"></span>
  <span class="tb-sep"></span><span class="tb-menu">動作 ▾</span>
  <span class="tb-right"><input class="treefind" placeholder="在樹中尋找" aria-label="在樹中尋找"><span class="tb-help">?</span></span></div>`;

function section(title, extra, count, body) {
  return `<section class="sec">
    <div class="sec-head"><span class="minus">⊟</span><b>${title}</b>${extra || ''}<span class="count">（ 共 ${count} 個物件 ）</span></div>
    ${TOOLBAR}${body}</section>`;
}

function chrome(crumbs, title, tabs) {
  $('#crumb').innerHTML = crumbs.map((c) => `<span>${c}</span>`).join('');
  $('#username').textContent = loadLocal('name') || '訪客';
  return `<div class="title-row">${title}</div>
    <div class="tabs">${tabs.map(([t, on]) => `<span class="tab ${on ? 'on' : ''}" ${on ? '' : 'data-locked'}>${t}</span>`).join('')}</div>`;
}

function renderHome() {
  $('#main').innerHTML = chrome(['產品', '我的工作'],
    `${ICON.doc}<span class="obj-title">我的工作</span>`,
    [['首頁', true], ['待辦事項', false], ['最近開啟', false], ['我的專案', false]]) + `
    <div class="sublinks"><a>開啟專案</a> | <a>系統公告</a></div>
    <section class="sec">
      <div class="sec-head"><span class="minus">⊟</span><b>開啟專案</b></div>
      <table class="form"><tbody>
        <tr><th>使用者名稱：</th><td><input id="name" maxlength="20" autocomplete="off" value="${esc(loadLocal('name'))}" placeholder="例：王小明"></td></tr>
        <tr><th>專案料號：</th><td><input id="code" maxlength="8" autocomplete="off" placeholder="PRJ-XXXX" style="text-transform:uppercase"></td></tr>
        <tr><th></th><td><button class="btn" id="open">開啟</button> <button class="btn" id="create">建立新專案</button></td></tr>
      </tbody></table>
    </section>
    <section class="sec">
      <div class="sec-head"><span class="minus">⊟</span><b>系統公告</b><span class="count">（ 共 3 個物件 ）</span></div>
      <div class="grid-wrap"><table class="grid"><thead><tr><th style="width:9em">日期</th><th>內容</th></tr></thead><tbody>
        <tr><td>2026/12/11</td><td>ECN 簽核流程已改為線上即時簽核。</td></tr>
        <tr><td>2026/12/02</td><td>成員描述欄位屬機密資料，預設遮蔽，按住「檢視」才會顯示。</td></tr>
        <tr><td>2026/11/20</td><td>按 Esc 可快速遮蔽所有機密欄位。</td></tr>
      </tbody></table></div>
    </section>`;
  bindLocked();
  const nameEl = $('#name'), codeEl = $('#code');
  const getName = () => {
    const n = nameEl.value.trim();
    if (!n) { toast('請輸入使用者名稱'); nameEl.focus(); return null; }
    saveLocal('name', n);
    return n;
  };
  $('#create').onclick = () => { const n = getName(); if (n) guard(() => createProject(n)); };
  $('#open').onclick = () => {
    const n = getName(); if (!n) return;
    const c = codeEl.value.trim().toUpperCase().replace(/^PRJ-?/, '');
    if (c.length !== 4) return toast('料號格式：PRJ-XXXX');
    guard(() => openProject(c, n));
  };
}

function renderProject() {
  const r = state.room, me = state.players.find((p) => p.uid === state.uid);
  const host = isHost();
  const myAlive = me && me.alive !== false;
  const voting = r.status === 'vote';
  const word = state.secret && state.secret.word;

  // 標題列：主持人的「動作」選單
  const actions = [];
  if (host && r.status === 'lobby') actions.push(['deal', `發布 ${ecn(1)}`, state.players.length < MIN_PLAYERS]);
  if (host && r.status === 'describe') actions.push(['startvote', `送出 ${ecn(r.round)} 簽核`]);
  if (host && r.status === 'end') actions.push(['reset', '重新開立專案']);
  actions.push(['leave', '關閉專案']);
  const menu = `<span class="actmenu"><button class="btn sm" id="actbtn">動作 ▾</button>
    <span class="menu" id="menu" hidden>${actions.map(([id, t, dis]) => `<button data-act="${id}" ${dis ? 'disabled' : ''}>${t}</button>`).join('')}</span></span>`;
  const title = `${menu}${ICON.doc}<span class="obj-title">Normal ECN - PRJ-${esc(state.code)}${r.round ? ` / ${ecn(r.round)}` : ''}</span>
    <span class="state">${STATUS_TEXT[r.status] || r.status}</span>`;

  let html = chrome(['產品', '專案', `PRJ-${esc(state.code)}`], title,
    [['詳細資訊', false], ['執行計劃', false], ['流程', true], ['記錄', false], ['變更清單', false], ['受影響物件', false], ['簽核設定', false]]);
  html += '<div class="sublinks"><a href="#sec-members">成員</a> | <a href="#sec-tasks">變更流程任務</a> | <a href="#sec-log">路由/處理記錄</a></div>';

  // 通知列
  if (r.status === 'lobby') {
    html += `<div class="notice">專案草稿中，目前 ${state.players.length} 位成員（至少 ${MIN_PLAYERS} 位）。${host ? '成員到齊後，請從「動作」選單發布 ECN。' : '請等候管理員發布 ECN。'}</div>`;
    if (host) {
      const n = state.players.length, maxK = Math.max(1, Math.floor((n - 1) / 2)), k = Math.min(r.undercoverCount || 1, maxK);
      html += `<div class="notice">異常件數量：<select id="k">${Array.from({ length: maxK }, (_, i) =>
        `<option value="${i + 1}" ${i + 1 === k ? 'selected' : ''}>${i + 1}</option>`).join('')}</select>
        <span class="muted">（建議 ${defaultUndercoverCount(n)}）</span></div>`;
    }
  }
  if (r.status === 'describe') {
    let msg = `${ecn(r.round)} 設計審查中：請依序口頭說明您負責的零件，但不要直接說出名稱。`;
    if (r.lastOut) msg = `${ecn(r.round - 1)} 簽核結果：<b>${esc(r.lastOut.name)}</b> 已停用。` + msg;
    if (r.tie && r.tie.length) msg = `${ecn(r.round - 1)} 平票（${r.tie.map(esc).join('、')}），無成員停用。` + msg;
    if (host) msg += '說明完畢後，從「動作」選單送出簽核。';
    html += `<div class="notice">${msg}</div>`;
  }
  if (voting) {
    const alive = alivePlayers();
    const n = alive.filter((p) => p.voteRound === r.voteId && p.vote).length;
    html += `<div class="notice warn">${ecn(r.round)} 簽核中（${n} / ${alive.length}）。${myAlive ? '請在「變更流程任務」中您的任務列選擇投票對象。' : '您的帳號已停用，無簽核權限。'}</div>`;
  }
  if (r.status === 'end' && r.result) {
    const civWin = r.result.winner === 'civilian';
    html += `<div class="notice ${civWin ? 'ok' : 'warn'}"><b>結案報告：${civWin ? '審查通過（平民勝）' : '異常件流出（臥底勝）'}</b>　
      標準件：<b>${esc(r.result.civilian)}</b>　異常件：<b>${esc(r.result.undercover)}</b>　
      異常件負責人：<b>${r.result.undercovers.map(esc).join('、')}</b></div>`;
  }

  // 成員（樹狀）
  const secretCell = r.status === 'lobby' || !word
    ? '<span class="muted">尚未指派</span>'
    : `<span class="secret ${state.revealed ? 'show' : ''}">${state.revealed ? esc(word) : '●●●●●●'}</span><button class="btn xs" id="peek">檢視</button>`;
  const memberRows = state.players.map((p) => {
    const alive = p.alive !== false, mine = p.uid === state.uid;
    return `<tr class="${alive ? '' : 'off'}"><td class="cb"><input type="checkbox" tabindex="-1"></td><td class="ic">${ICON.user}</td>
      <td class="tree2">${esc(p.name)}${p.uid === r.host ? '（管理員）' : ''}</td>
      <td>${alive ? '啟用' : '已停用'}</td>
      <td>${mine ? secretCell : ''}</td><td class="muted">${mine ? '本人' : ''}</td></tr>`;
  }).join('');
  html += `<div id="sec-members">` + section('成員', '<select class="mini"><option>依角色顯示成員</option></select>', state.players.length + 1,
    `<div class="grid-wrap"><table class="grid"><thead><tr><th class="cb"><input type="checkbox" tabindex="-1"></th><th class="ic"></th>
      <th>角色/成員 ↑</th><th>狀況</th><th>描述</th><th>備註</th></tr></thead><tbody>
      <tr><td class="cb"><input type="checkbox" tabindex="-1"></td><td class="ic">${ICON.role}</td><td class="tree1">⊟ 設計審查小組</td><td></td><td></td><td></td></tr>
      ${memberRows}</tbody></table></div>
      <div class="sel-count">（ 已選取 0 個物件 ）</div>`) + '</div>';

  // 變更流程任務：每位成員一列簽核任務
  const flow = `ECNForm_Workflow_PRJ-${esc(state.code)}_${r.round ? ecn(r.round) : 'DRAFT'}`;
  const taskRows = r.status === 'lobby' ? '' : state.players.map((p) => {
    const alive = p.alive !== false, mine = p.uid === state.uid;
    const done = alive && p.voteRound === r.voteId && p.vote && (voting || r.status !== 'describe');
    let vote = '';
    if (voting && mine && alive) {
      const cur = me.voteRound === r.voteId ? me.vote : '';
      vote = `<select id="vote"><option value="">— 選擇駁回對象 —</option>${alivePlayers().filter((q) => q.uid !== state.uid)
        .map((q) => `<option value="${esc(q.uid)}" ${q.uid === cur ? 'selected' : ''}>Reject ${esc(q.name)}</option>`).join('')}</select>`;
    } else if (voting && alive) vote = done ? 'Submitted' : '';
    const status = !alive ? '已終止' : r.status === 'end' ? '已完成' : voting ? (done ? '已完成' : '執行中') : '執行中';
    return `<tr class="${alive ? '' : 'off'}"><td class="cb"><input type="checkbox" tabindex="-1"></td>
      <td class="tree2">${ICON.task}Review</td><td>${done ? '✔' : ''}</td><td>${esc(p.name)}</td>
      <td class="link">${flow}</td><td>${status}</td><td>${vote}</td>
      <td>${voting ? 'false' : 'false'}</td><td>${fmtTime(r.roundStartedAt)}</td><td>${done ? fmtTime(p.votedAt) : ''}</td></tr>`;
  }).join('');
  html += `<div id="sec-tasks">` + section('變更流程任務', '<select class="mini"><option>全部</option></select>',
    r.status === 'lobby' ? 0 : state.players.length + 1,
    `<div class="grid-wrap"><table class="grid tasks"><thead><tr><th class="cb"><input type="checkbox" tabindex="-1"></th>
      <th>變更物件/相關任務</th><th></th><th>工作負責人</th><th>流程</th><th>流程狀況</th><th>投票</th><th>逾期</th><th>開始日期</th><th>完成日期</th></tr></thead><tbody>
      ${r.status === 'lobby' ? '<tr><td></td><td colspan="9" class="muted">尚未發布變更單</td></tr>' : `
      <tr><td class="cb"><input type="checkbox" tabindex="-1"></td><td class="tree1">⊟ ${ICON.doc}PRJ-${esc(state.code)}, Normal ECN - ${ecn(r.round)}</td>
        <td></td><td></td><td></td><td></td><td></td><td>false</td><td></td><td></td></tr>${taskRows}`}
      </tbody></table></div>`) + '</div>';

  // 路由/處理記錄
  const log = (r.log || []).slice().reverse().map((l) =>
    `<tr><td class="nowrap">${fmtTime(l.t)}</td><td>${esc(l.text)}</td></tr>`).join('');
  html += `<div id="sec-log">` + section('路由/處理記錄', '', (r.log || []).length,
    `<div class="grid-wrap"><table class="grid"><thead><tr><th style="width:13em">時間</th><th>內容</th></tr></thead>
      <tbody>${log || '<tr><td colspan="2" class="muted">尚無紀錄</td></tr>'}</tbody></table></div>`) + '</div>';

  $('#main').innerHTML = html;
  bindLocked();

  const peek = $('#peek');
  if (peek) peek.addEventListener('pointerdown', (e) => { e.preventDefault(); state.revealed = true; render(); });
  const voteSel = $('#vote');
  if (voteSel) voteSel.onchange = () => { if (voteSel.value) guard(() => castVote(voteSel.value)); };
  const kSel = $('#k');
  if (kSel) kSel.onchange = () => guard(() => store.updateRoom(state.code, { undercoverCount: Number(kSel.value) }));
  $('#actbtn').onclick = (e) => { e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; };
  const acts = { deal: hostDeal, startvote: hostStartVote, reset: hostReset, leave: async () => leave() };
  document.querySelectorAll('[data-act]').forEach((b) => {
    b.onclick = () => { $('#menu').hidden = true; guard(acts[b.dataset.act]); };
  });
}

function bindLocked() {
  document.querySelectorAll('#main [data-locked]').forEach((el) => {
    el.onclick = () => toast('您沒有此頁籤的存取權限，請洽系統管理員。');
  });
}
addEventListener('click', () => { const m = $('#menu'); if (m) m.hidden = true; });

async function guard(fn) {
  if (state.busy) return;
  state.busy = true;
  try { await fn(); } catch (e) { console.error(e); toast('作業失敗：' + (e.message || e)); } finally { state.busy = false; }
}

// 放開「檢視」就遮回去（重新 render 後按鈕被換掉，所以掛在 window）；Esc 也會立刻遮蔽
const hideSecret = () => { if (state.revealed) { state.revealed = false; render(); } };
addEventListener('pointerup', hideSecret);
addEventListener('pointercancel', hideSecret);
addEventListener('blur', hideSecret);
addEventListener('keydown', (e) => { if (e.key === 'Escape') hideSecret(); });

// ---------------- 啟動 ----------------
try {
  state.uid = await store.init();
} catch (e) {
  console.error(e);
  $('#main').innerHTML = `<div class="card">系統連線失敗：${esc(e.message || e)}</div>`;
  throw e;
}
const fromHash = location.hash.replace(/^#PRJ-/, '').toUpperCase();
const saved = fromHash.length === 4 ? fromHash : loadLocal('room');
if (saved) enter(saved); else render();
