// PLM Portal：外觀是 PLM 系統，裡面是「誰是臥底」。
// 對照：專案料號＝房號、指派零件描述＝你的詞、ECN＝一輪、簽核駁回＝投票、成員停用＝出局。
import { firebaseConfig } from './firebase-config.js';
import { deal, tally, winner, newRoomCode, defaultUndercoverCount, MIN_PLAYERS } from './game.js';

const store = firebaseConfig.apiKey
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
  history.replaceState(null, '', location.pathname);
  render();
}

function enter(code) {
  state.unsub.forEach((u) => u());
  state.code = code;
  saveLocal('room', code);
  history.replaceState(null, '', `#PRJ-${code}`);
  state.unsub = [
    store.watchRoom(code, (r) => { state.room = r; render(); hostAutomation(); }),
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
    status: 'describe', round: 1, voteId: 0, lastOut: null, tie: [], result: null,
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
      status: 'describe', round: r.round + 1, lastOut: null, tie: res.tie.map(nameOf),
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
      status: 'describe', round: r.round + 1, lastOut: { uid: res.out, name: outName }, tie: [],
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
  await store.setPlayer(state.code, state.uid, { vote: target, voteRound: state.room.voteId });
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

function renderHome() {
  $('#crumb').innerHTML = '<span>首頁</span><span>我的工作</span>';
  $('#main').innerHTML = `
    <h1 class="page-title">我的工作</h1>
    <div class="grid2">
      <section class="card">
        <h2>開啟專案</h2>
        <label class="field"><span>使用者名稱</span><input id="name" maxlength="20" autocomplete="off" value="${esc(loadLocal('name'))}" placeholder="例：王小明"></label>
        <label class="field"><span>專案料號</span><input id="code" maxlength="8" autocomplete="off" placeholder="PRJ-XXXX" style="text-transform:uppercase"></label>
        <div class="row"><button class="btn primary" id="open">開啟</button><button class="btn" id="create">建立新專案</button></div>
      </section>
      <section class="card">
        <h2>系統公告</h2>
        <table class="tbl"><tbody>
          <tr><td class="muted nowrap">12/11</td><td>ECN 簽核流程已改為線上即時簽核。</td></tr>
          <tr><td class="muted nowrap">12/02</td><td>零件描述欄位屬機密資料，預設遮蔽，按住「檢視」才會顯示。</td></tr>
          <tr><td class="muted nowrap">11/20</td><td>按 Esc 可快速遮蔽所有機密欄位。</td></tr>
        </tbody></table>
      </section>
    </div>`;
  const nameEl = $('#name'), codeEl = $('#code');
  const getName = () => {
    const n = nameEl.value.trim();
    if (!n) { toast('請輸入使用者名稱'); nameEl.focus(); return null; }
    saveLocal('name', n);
    return n;
  };
  $('#create').onclick = async () => { const n = getName(); if (n) guard(() => createProject(n)); };
  $('#open').onclick = async () => {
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
  $('#crumb').innerHTML = `<span>首頁</span><span>專案</span><span>PRJ-${esc(state.code)}</span>`;

  const word = state.secret && state.secret.word;
  const wordCell = r.status === 'lobby' || !word
    ? '<span class="muted">尚未指派</span>'
    : `<span class="secret ${state.revealed ? 'show' : ''}" id="secret">${state.revealed ? esc(word) : '●●●●●●'}</span>
       <button class="btn sm" id="peek" title="按住檢視">檢視</button>`;

  const voting = r.status === 'vote';
  const rows = state.players.map((p, i) => {
    const alive = p.alive !== false;
    const signed = voting && alive && p.voteRound === r.voteId && p.vote;
    let action = '';
    if (voting && myAlive && alive && p.uid !== state.uid) {
      const chosen = me.voteRound === r.voteId && me.vote === p.uid;
      action = `<button class="btn sm ${chosen ? 'danger' : ''}" data-vote="${esc(p.uid)}">${chosen ? '已駁回' : '駁回'}</button>`;
    }
    return `<tr class="${alive ? '' : 'disabled'}">
      <td class="mono">${String(i + 1).padStart(2, '0')}</td>
      <td>${esc(p.name)}${p.uid === state.uid ? ' <span class="tag">本人</span>' : ''}${p.uid === r.host ? ' <span class="tag">管理員</span>' : ''}</td>
      <td>${alive ? '<span class="dot ok"></span>啟用' : '<span class="dot off"></span>已停用'}</td>
      <td>${voting ? (alive ? (signed ? '已簽核' : '<span class="muted">待簽核</span>') : '—') : '—'}</td>
      <td class="right">${action}</td></tr>`;
  }).join('');

  let notice = '';
  if (r.status === 'describe' && r.lastOut) notice = `<div class="notice warn">${ecn(r.round - 1)} 簽核結果：<b>${esc(r.lastOut.name)}</b> 已停用。請繼續審查 ${ecn(r.round)}。</div>`;
  if (r.status === 'describe' && r.tie && r.tie.length) notice = `<div class="notice">${ecn(r.round - 1)} 平票（${r.tie.map(esc).join('、')}），無成員停用。請繼續審查 ${ecn(r.round)}。</div>`;
  if (voting) {
    const alive = alivePlayers();
    const n = alive.filter((p) => p.voteRound === r.voteId && p.vote).length;
    notice = `<div class="notice info">${ecn(r.round)} 簽核中：${n} / ${alive.length} 已簽核。${myAlive ? '請在成員列表選擇要駁回的對象（可改選）。' : '您的帳號已停用，無簽核權限。'}</div>`;
  }
  if (r.status === 'end' && r.result) {
    const civWin = r.result.winner === 'civilian';
    notice = `<div class="notice ${civWin ? 'ok' : 'warn'}">
      <b>結案報告：${civWin ? '審查通過（平民勝）' : '異常件流出（臥底勝）'}</b><br>
      標準件描述：<b>${esc(r.result.civilian)}</b>　異常件描述：<b>${esc(r.result.undercover)}</b><br>
      異常件負責人：<b>${r.result.undercovers.map(esc).join('、')}</b></div>`;
  }

  let admin = '';
  if (host) {
    const n = state.players.length;
    const maxK = Math.max(1, Math.floor((n - 1) / 2));
    const k = Math.min(r.undercoverCount || 1, maxK);
    const opts = Array.from({ length: maxK }, (_, i) => `<option value="${i + 1}" ${i + 1 === k ? 'selected' : ''}>${i + 1}</option>`).join('');
    admin = `<section class="card">
      <h2>專案管理（管理員）</h2>
      ${r.status === 'lobby' ? `
        <div class="row wrap">
          <label class="field inline"><span>異常件數量</span><select id="k">${opts}</select></label>
          <span class="muted">建議：${defaultUndercoverCount(n)}（目前 ${n} 位成員，至少 ${MIN_PLAYERS} 位）</span>
        </div>
        <div class="row"><button class="btn primary" id="deal" ${n < MIN_PLAYERS ? 'disabled' : ''}>發布 ${ecn(1)}</button></div>` : ''}
      ${r.status === 'describe' ? `<div class="row"><button class="btn primary" id="startvote">送出 ${ecn(r.round)} 簽核</button><span class="muted">大家描述完後再送出</span></div>` : ''}
      ${voting ? '<div class="muted">全部成員簽核後會自動結算。</div>' : ''}
      ${r.status === 'end' ? '<div class="row"><button class="btn primary" id="reset">重新開立專案</button></div>' : ''}
    </section>`;
  }

  const log = (r.log || []).slice().reverse().map((l) =>
    `<tr><td class="mono muted nowrap">${new Date(l.t).toLocaleTimeString('zh-TW', { hour12: false })}</td><td>${esc(l.text)}</td></tr>`).join('');

  $('#main').innerHTML = `
    <div class="title-row">
      <h1 class="page-title">PRJ-${esc(state.code)}</h1>
      <span class="status s-${r.status}">${STATUS_TEXT[r.status] || r.status}</span>
      <button class="btn sm ghost" id="leave">關閉專案</button>
    </div>
    ${notice}
    <div class="grid2">
      <section class="card">
        <h2>專案資訊</h2>
        <table class="kv"><tbody>
          <tr><th>專案料號</th><td class="mono">PRJ-${esc(state.code)}</td></tr>
          <tr><th>目前變更單</th><td class="mono">${r.round ? ecn(r.round) : '—'}</td></tr>
          <tr><th>指派零件描述</th><td>${wordCell}</td></tr>
          <tr><th>我的帳號狀態</th><td>${me ? (myAlive ? '啟用' : '已停用') : '<span class="muted">非專案成員</span>'}</td></tr>
        </tbody></table>
      </section>
      ${admin || `<section class="card"><h2>作業說明</h2><ol class="steps">
        <li>管理員發布 ECN 後，「指派零件描述」會顯示您負責的零件。</li>
        <li>輪流口頭說明您的零件，但不要直接說出名稱。</li>
        <li>簽核時駁回您認為描述不一致的成員。</li></ol></section>`}
    </div>
    <section class="card">
      <h2>專案成員 <span class="muted small">${state.players.length} 位</span></h2>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>序號</th><th>姓名</th><th>帳號狀態</th><th>簽核</th><th></th></tr></thead>
        <tbody>${rows || '<tr><td colspan="5" class="muted">尚無成員</td></tr>'}</tbody></table></div>
    </section>
    <section class="card">
      <h2>稽核紀錄</h2>
      <table class="tbl"><tbody>${log || '<tr><td class="muted">尚無紀錄</td></tr>'}</tbody></table>
    </section>`;

  $('#leave').onclick = leave;
  const peek = $('#peek');
  if (peek) {
    peek.addEventListener('pointerdown', (e) => { e.preventDefault(); state.revealed = true; render(); });
  }
  document.querySelectorAll('[data-vote]').forEach((b) => { b.onclick = () => guard(() => castVote(b.dataset.vote)); });
  const kSel = $('#k');
  if (kSel) kSel.onchange = () => guard(() => store.updateRoom(state.code, { undercoverCount: Number(kSel.value) }));
  const bind = (id, fn) => { const el = $(id); if (el) el.onclick = () => guard(fn); };
  bind('#deal', hostDeal);
  bind('#startvote', hostStartVote);
  bind('#reset', hostReset);
}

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
