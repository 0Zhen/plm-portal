// PLM Portal：外觀是 PLM 系統，裡面是「誰是臥底」。
// 對照：專案料號＝房號、指派零件描述＝你的詞、ECN＝一輪、簽核駁回＝投票、成員停用＝出局。
import { firebaseConfig } from './firebase-config.js';
import { deal, tally, winner, newRoomCode, defaultUndercoverCount, MIN_PLAYERS, BLANK_MIN_PLAYERS } from './game.js';
import { CATEGORIES, WORD_PAIRS, pairKey } from './words.js';
import { HINTS, GENERIC_HINTS } from './hints.js';
import { FACES, partName, rollDice, onesWild, countFace, isValidBid, minRaise, botDecide, nextTurn } from './dice.js';
import { HAND_NAMES, ACTION_NAMES, cardText, isRedSuit, newDeck, evaluate, compareHands, buildPots, botAction } from './holdem.js';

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
  tab: 'flow',
  uid: null, code: null, room: null, players: [], secret: null,
  revealed: false, unsub: [], tallying: null, busy: false, chat: [], collapsed: {},
};
try { state.collapsed = JSON.parse(loadLocal('collapsed') || '{}'); } catch { /* 忽略 */ }

function saveLocal(k, v) { try { localStorage.setItem('plm:' + k, v); } catch { /* 無痕模式 */ } }
function loadLocal(k) { try { return localStorage.getItem('plm:' + k) || ''; } catch { return ''; } }

// ---------------- 進出房間 ----------------
function leave() {
  state.unsub.forEach((u) => u());
  Object.assign(state, { code: null, room: null, players: [], secret: null, unsub: [], revealed: false, chat: [], tab: 'flow' });
  saveLocal('room', '');
  history.replaceState(null, '', location.pathname + location.search);
  render();
}

function enter(code) {
  state.unsub.forEach((u) => u());
  state.rejoinTried = false;
  state.playersLoaded = false;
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
      state.playersLoaded = true;
      render(); hostAutomation(); autoRejoin(code);
    }),
    store.watchSecret(code, state.uid, (s) => { state.secret = s; render(); }),
    store.watchChat(code, (msgs) => { state.chat = msgs; renderChat(); }),
  ];
}

async function createProject(name, type = 'ecn') {
  let code;
  for (let i = 0; i < 5; i++) { code = newRoomCode(); if (!(await store.getRoom(code))) break; }
  const base = { host: state.uid, type, status: 'lobby', round: 0, result: null, log: [], createdAt: Date.now() };
  const byType = {
    dice: { startDice: 5, wild: true, counts: {}, order: [], seq: 0, bid: null, bids: [], reveal: null },
    poker: { startChips: 1000, sb: 10, bb: 20, turnSec: 60, order: [], stacks: {}, seq: 0, showdown: null },
    ecn: { voteId: 0, undercoverCount: 1, lastOut: null, tie: [] },
  };
  await store.createRoom(code, { ...base, ...(byType[type] || byType.ecn) });
  await store.setPlayer(code, state.uid, { name, joinedAt: Date.now(), alive: true, vote: null, voteRound: 0 });
  enter(code);
}

// 把自己加進專案：大廳時是正式成員；遊戲進行中列為候補（alive=false, pending=true），下一局再參加
async function joinRoom(code, room, name) {
  const lobby = room.status === 'lobby';
  await store.setPlayer(code, state.uid, {
    name, joinedAt: Date.now(), alive: lobby, pending: !lobby, vote: null, voteRound: 0,
  });
  if (!lobby) toast('專案審查中，您已列為候補成員，下一局開始時加入');
}

async function openProject(code, name) {
  const room = await store.getRoom(code);
  if (!room) return toast(`查無專案 PRJ-${code}`);
  const me = await store.getPlayer(code, state.uid);
  if (me) await store.setPlayer(code, state.uid, { name });           // 原本的成員回來：只更新名字
  else await joinRoom(code, room, name);
  enter(code);
}

async function autoRejoin(code) {
  if (state.rejoinTried || !state.room || state.code !== code) return;
  if (state.players.some((p) => p.uid === state.uid)) { state.rejoinTried = true; return; }
  const name = loadLocal('name');
  if (!name) return;
  state.rejoinTried = true;
  try { await joinRoom(code, state.room, name); } catch (e) { console.error('rejoin', e); }
}

// 邀請連結：打開就進到這個專案（第一次來的人會被請求輸入名字）
const inviteUrl = () => `${location.origin}${location.pathname}${location.search}#PRJ-${state.code}`;
async function copyInvite() {
  const url = inviteUrl();
  try {
    await navigator.clipboard.writeText(url);
    toast('已複製邀請連結，貼給要加入的人即可');
  } catch {
    prompt('請複製這個連結：', url); // 部分瀏覽器不允許直接寫剪貼簿
  }
}

// 點連結進來、還不是成員的人：輸入名字後加入
async function joinFromLink(name) {
  const n = name.trim().slice(0, 20);
  if (!n) return toast('請輸入名字');
  saveLocal('name', n);
  state.rejoinTried = true;
  await joinRoom(state.code, state.room, n);
}

// ---------------- 只剩機器人時自動重新開始 ----------------
const PLAYING = { ecn: ['describe', 'vote'], dice: ['bidding', 'reveal'], poker: ['betting', 'showdown'] };
const RESTART_DELAY = 5000;
// 遊戲進行中，還沒出局的真人數
function humansLeft(r) {
  const humans = state.players.filter((p) => !p.uid.startsWith('bot-'));
  if (r.type === 'poker') return humans.filter((p) => ((r.stacks || {})[p.uid] || 0) > 0).length;
  if (r.type === 'dice') return humans.filter((p) => ((r.counts || {})[p.uid] || 0) > 0).length;
  return humans.filter((p) => p.alive !== false && !p.pending).length;
}
const botsOnly = (r) => !!r && (PLAYING[r.type || 'ecn'] || []).includes(r.status)
  && state.players.some((p) => p.uid.startsWith('bot-')) && humansLeft(r) === 0;
function botsOnlyNotice(r) {
  return botsOnly(r) ? '<div class="notice warn">真人成員都已出局，只剩系統帳號。5 秒後自動重新開始新的一局（本局不計分）。</div>' : '';
}
// 主持人：偵測到就排程重新開始；回傳 true 代表這次不用再做其他自動化
function autoRestartIfBotsOnly() {
  const r = state.room;
  if (!botsOnly(r)) return false;
  state.botTimers = state.botTimers || {};
  const tag = `restart-${r.type}-${r.gameId}`;
  if (state.botTimers[tag]) return true;
  state.botTimers[tag] = setTimeout(() => guardBot(async () => {
    if (!botsOnly(state.room)) return;
    const type = state.room.type || 'ecn';
    const msg = '真人成員都已出局，只剩系統帳號，自動重新開始';
    if (type === 'poker') await pokerReset(msg);
    else if (type === 'dice') await diceReset(msg);
    else await hostReset(msg);
    // 等房間狀態回到草稿後再開新局
    setTimeout(() => guardBot(async () => {
      if (state.room.status !== 'lobby') return;
      if (type === 'poker') await pokerStart();
      else if (type === 'dice') await diceStart();
      else await hostDeal();
    }), 1500);
  }), RESTART_DELAY);
  return true;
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

// 每局每輪一個註解鍵；新局換 gameId，不用清舊資料
const noteKey = (r, k) => `g${r.gameId || 0}r${k}`;
// 第 k 輪的發言順序：活著的人依加入順序，每輪換一個人先說
function speakOrder(r, k) {
  const alive = alivePlayers();
  if (!alive.length) return [];
  const s0 = (k - 1) % alive.length;
  return alive.slice(s0).concat(alive.slice(0, s0));
}
function currentSpeaker(r) {
  return speakOrder(r, r.round).find((p) => !(p.notes || {})[noteKey(r, r.round)]) || null;
}
async function submitNote(text) {
  const r = state.room, me = state.players.find((p) => p.uid === state.uid);
  const t = text.trim().slice(0, 100);
  if (!t) return toast('請輸入註解');
  await store.setPlayer(state.code, state.uid, { notes: { ...(me.notes || {}), [noteKey(r, r.round)]: t }, notedAt: Date.now() });
}

async function hostDeal() {
  const uids = state.players.map((p) => p.uid);
  if (uids.length < MIN_PLAYERS) return toast(`至少要 ${MIN_PLAYERS} 位成員才能發布`);
  const k = state.room.undercoverCount || 1;
  const cat = state.room.category || 'all';
  const prev = (await store.getHostData(state.code)) || {};
  let used = new Set(prev.used || []);
  let pairs;
  if (cat === 'custom') {
    // 自訂題目：只存在主持人瀏覽器，發布時才寫進只有主持人讀得到的資料
    const a = (state.customA || '').trim(), b = (state.customB || '').trim();
    if (!a || !b) return toast('請輸入兩個自訂詞');
    if (a === b) return toast('兩個自訂詞不能一樣');
    if (a.length > 20 || b.length > 20) return toast('自訂詞最多 20 字');
    pairs = [[a, b]];
  } else {
    const pool = cat === 'all' ? WORD_PAIRS : (CATEGORIES.find((c) => c.id === cat) || { pairs: WORD_PAIRS }).pairs;
    pairs = pool.filter((pr) => !used.has(pairKey(pr)));
    if (!pairs.length) {
      // 這個類別全部出過了：清掉這個類別的紀錄，從頭再來
      pool.forEach((pr) => used.delete(pairKey(pr)));
      pairs = pool;
      toast('這個類別的題目都出過了，重新開始抽題');
    }
  }
  const d = deal(uids, k, pairs, state.room.blankCount || 0);
  used.add(pairKey([d.civilian, d.undercover]));
  state.hostData = { ...d, used: [...used] };
  await store.setHostData(state.code, state.hostData);
  if (cat === 'custom') { state.customA = ''; state.customB = ''; }
  for (const uid of uids) {
    const role = d.roles[uid];
    await store.setSecret(state.code, uid, role === 'blank'
      ? { word: '', blank: true }
      : { word: role === 'undercover' ? d.undercover : d.civilian });
    await store.setPlayer(state.code, uid, { alive: true, pending: false, vote: null, voteRound: 0 });
  }
  await store.updateRoom(state.code, {
    status: 'describe', round: 1, voteId: 0, lastOut: null, tie: [], result: null, roundStartedAt: Date.now(),
    gameId: (state.room.gameId || 0) + 1, roundStarts: { 1: Date.now() },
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
// 主持人自動化的外層：寫入失敗時清掉記號並提示，下一次資料變動會再試，不會默默卡住
async function hostAutomation() {
  try {
    await hostAutomationStep();
  } catch (e) {
    console.error('hostAutomation', e);
    state.tallying = null;
    state.autoVoted = null;
    toast('自動結算失敗，將自動重試：' + (e.code || e.message || e));
  }
}

async function hostAutomationStep() {
  const r = state.room;
  if (!isHost() || !r) return;
  if (autoRestartIfBotsOnly()) return;
  if (r.type === 'dice') return diceAutomation();
  if (r.type === 'poker') return pokerAutomation();
  if (r.status === 'describe') {
    const tag = `${r.gameId}-${r.round}`;
    const sp = currentSpeaker(r);
    if (sp && isBot(sp)) scheduleBot(`${tag}-${sp.uid}-note`, () => botNote(sp.uid));
    if (alivePlayers().length && !sp && state.autoVoted !== tag) {
      state.autoVoted = tag;
      await hostStartVote();
    }
    return;
  }
  if (r.status !== 'vote') return;
  for (const b of alivePlayers().filter((p) => isBot(p) && p.voteRound !== r.voteId)) {
    scheduleBot(`${r.gameId}-v${r.voteId}-${b.uid}`, () => botVote(b.uid));
  }
  const alive = alivePlayers();
  const voted = alive.filter((p) => p.voteRound === r.voteId && p.vote);
  // 記號要含局數：voteId 每局從 1 開始，只記 voteId 會讓第二局的第一次簽核被當成「算過了」
  const tallyTag = `${r.gameId}-${r.voteId}`;
  if (voted.length < alive.length || state.tallying === tallyTag) return;
  state.tallying = tallyTag;

  const votes = Object.fromEntries(voted.map((p) => [p.uid, p.vote]));
  const res = tally(votes, alive.map((p) => p.uid));
  // 投中臥底或白板的人加 1 分。先記在只有主持人讀得到的資料，遊戲結束才併入公開分數，避免洩漏身分
  const hdv = await store.getHostData(state.code);
  if (hdv && hdv.roles) {
    const bonus = { ...(hdv.bonus || {}) };
    for (const [voter, target] of Object.entries(votes)) {
      const role = hdv.roles[target];
      if (role && role !== 'civilian') bonus[voter] = (bonus[voter] || 0) + 1;
    }
    await store.setHostData(state.code, { ...hdv, bonus });
    state.hostData = { ...hdv, bonus, gameId: r.gameId };
  }
  if (!res.out) {
    const none = res.tie.length === 0; // 全部棄權
    await store.updateRoom(state.code, {
      status: 'describe', round: r.round + 1, lastOut: null, tie: res.tie.map(nameOf), noVote: none, roundStartedAt: Date.now(), roundStarts: { ...(r.roundStarts || {}), [r.round + 1]: Date.now() },
      log: logLine(none ? `${ecn(r.round)} 無有效駁回票（全部棄權），無成員停用` : `${ecn(r.round)} 平票（${res.tie.map(nameOf).join('、')}），無成員停用`),
    });
    return;
  }
  await store.setPlayer(state.code, res.out, { alive: false });
  const hd = await store.getHostData(state.code);
  const stillAlive = alive.filter((p) => p.uid !== res.out).map((p) => p.uid);
  const w = winner(hd.roles, stillAlive);
  const outName = nameOf(res.out);
  if (w) {
    // 計分：平民方贏每人 +1；臥底方（臥底＋白板）贏每人 +3；再加上投中臥底／白板的次數
    const scores = { ...(r.scores || {}) };
    const delta = [];
    for (const [uid, role] of Object.entries(hd.roles)) {
      const side = role === 'civilian' ? 'civilian' : 'undercover';
      const win = side === w;
      const pts = (win ? (side === 'civilian' ? 1 : 3) : 0) + ((hd.bonus || {})[uid] || 0);
      const prev = scores[uid] || { points: 0, wins: 0, games: 0 };
      scores[uid] = { name: nameOf(uid), points: prev.points + pts, wins: prev.wins + (win ? 1 : 0), games: prev.games + 1 };
      delta.push({ name: nameOf(uid), pts });
    }
    await store.updateRoom(state.code, {
      status: 'end', lastOut: { uid: res.out, name: outName }, tie: [], scores,
      result: {
        delta,
        winner: w, civilian: hd.civilian, undercover: hd.undercover,
        undercovers: Object.keys(hd.roles).filter((u) => hd.roles[u] === 'undercover').map(nameOf),
        blanks: Object.keys(hd.roles).filter((u) => hd.roles[u] === 'blank').map(nameOf),
      },
      log: logLine(`${ecn(r.round)} 駁回 ${outName}（${res.counts[res.out]} 票），專案結案`),
    });
  } else {
    await store.updateRoom(state.code, {
      status: 'describe', round: r.round + 1, lastOut: { uid: res.out, name: outName }, tie: [], noVote: false, roundStartedAt: Date.now(), roundStarts: { ...(r.roundStarts || {}), [r.round + 1]: Date.now() },
      log: logLine(`${ecn(r.round)} 駁回 ${outName}（${res.counts[res.out]} 票），帳號已停用`),
    });
  }
}

// ---------------- 機器人（不用 AI）----------------
// 由主持人的瀏覽器代為操作：輪到它就挑一句預寫的提示，投票時駁回描述跟自己的詞最不像的人。
const BOT_NAMES = ['自動審查員 A', '自動審查員 B', '自動審查員 C', '自動審查員 D'];
const MAX_BOTS = 4;
const isBot = (p) => p.uid.startsWith('bot-');

async function hostAddBot() {
  const bots = state.players.filter(isBot);
  if (bots.length >= MAX_BOTS) return toast(`最多 ${MAX_BOTS} 個機器人`);
  const name = BOT_NAMES.find((n) => !bots.some((b) => b.name === n)) || `自動審查員 ${bots.length + 1}`;
  const uid = 'bot-' + Math.random().toString(36).slice(2, 10);
  await store.setPlayer(state.code, uid, { name, joinedAt: Date.now(), alive: true, pending: false, vote: null, voteRound: 0, bot: true });
}
async function hostRemoveBot() {
  const bots = state.players.filter(isBot);
  if (bots.length) await store.deletePlayer(state.code, bots[bots.length - 1].uid);
}

async function ensureHostData() {
  if (!state.hostData || state.hostData.gameId !== state.room.gameId) {
    const hd = await store.getHostData(state.code);
    if (hd) state.hostData = { ...hd, gameId: state.room.gameId };
  }
  return state.hostData;
}
const botWord = (uid) => {
  const hd = state.hostData;
  if (!hd || !hd.roles[uid]) return '';
  if (hd.roles[uid] === 'blank') return ''; // 白板機器人不知道詞，只能用籠統的描述
  return hd.roles[uid] === 'undercover' ? hd.undercover : hd.civilian;
};

// 同一件事只排一次；2～4 秒後才動作，看起來像真人在打字
function scheduleBot(tag, fn) {
  state.botTimers = state.botTimers || {};
  if (state.botTimers[tag]) return;
  state.botTimers[tag] = setTimeout(() => guardBot(fn), 2000 + Math.random() * 2000);
}
async function guardBot(fn) {
  try { await fn(); } catch (e) { console.error('bot', e); }
}

async function botNote(uid) {
  const r = state.room;
  if (!isHost() || !r || r.status !== 'describe') return;
  const sp = currentSpeaker(r);
  if (!sp || sp.uid !== uid) return;
  await ensureHostData();
  const word = botWord(uid);
  const mine = state.players.find((p) => p.uid === uid) || {};
  const said = new Set(Object.values(mine.notes || {}));
  const others = new Set(state.players.flatMap((p) => Object.values(p.notes || {})));
  const pool = (HINTS[word] || GENERIC_HINTS).filter((h) => !said.has(h) && !others.has(h));
  const fallback = GENERIC_HINTS.filter((h) => !said.has(h));
  const text = (pool[0] || fallback[Math.floor(Math.random() * fallback.length)] || '同上').slice(0, 100);
  await store.setPlayer(state.code, uid, { notes: { ...(mine.notes || {}), [noteKey(r, r.round)]: text }, notedAt: Date.now() });
}

// 兩段文字有多少共同的字（粗略的相似度）
function overlap(a, b) {
  const set = new Set([...b]);
  let n = 0;
  for (const ch of new Set([...a])) if (set.has(ch)) n++;
  return n / Math.max(1, new Set([...a]).size);
}

async function botVote(uid) {
  const r = state.room;
  if (!isHost() || !r || r.status !== 'vote') return;
  const me = state.players.find((p) => p.uid === uid);
  if (!me || me.alive === false || me.voteRound === r.voteId) return;
  await ensureHostData();
  const word = botWord(uid);
  const ref = word + (HINTS[word] || []).join('');
  const cands = alivePlayers().filter((p) => p.uid !== uid);
  if (!cands.length) return;
  const prefix = `g${r.gameId || 0}r`;
  const score = (p) => overlap(Object.entries(p.notes || {}).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v).join(''), ref);
  let target;
  if (Math.random() < 0.2) target = cands[Math.floor(Math.random() * cands.length)];
  else {
    const scored = cands.map((p) => ({ p, s: score(p) + Math.random() * 0.05 }));
    scored.sort((a, b) => a.s - b.s);
    target = scored[0].p;
  }
  await store.setPlayer(state.code, uid, { vote: target.uid, voteRound: r.voteId, votedAt: Date.now() });
}

// 開局前移除成員（例如同一個人用不同瀏覽器開，出現重複）
async function hostRemovePlayer(uid) {
  if (!isHost() || state.room.status !== 'lobby' || uid === state.room.host) return;
  await store.deletePlayer(state.code, uid);
}

async function hostReset(msg = '專案重新開立，等待成員加入') {
  for (const p of state.players) await store.setPlayer(state.code, p.uid, { alive: true, pending: false, vote: null, voteRound: 0 });
  await store.updateRoom(state.code, {
    status: 'lobby', round: 0, lastOut: null, tie: [], result: null,
    log: logLine(msg),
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
  renderChat();
  renderNav();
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
  const closed = !!state.collapsed[title];
  return `<section class="sec">
    <div class="sec-head"><button class="minus" data-collapse="${title}" aria-expanded="${!closed}" title="${closed ? '展開' : '收合'}">${closed ? '⊞' : '⊟'}</button><b>${title}</b>${extra || ''}<span class="count">（ 共 ${count} 個物件 ）</span></div>
    ${closed ? '' : TOOLBAR + body}</section>`;
}
function toggleSection(title) {
  state.collapsed[title] = !state.collapsed[title];
  saveLocal('collapsed', JSON.stringify(state.collapsed));
}

function chrome(crumbs, title, tabs) {
  $('#crumb').innerHTML = crumbs.map((c) => `<span>${c}</span>`).join('');
  $('#username').textContent = loadLocal('name') || '訪客';
  // tabs: [標題, 是否目前頁籤, 可切換的頁籤代號（沒有就是鎖住的假頁籤）]
  return `<div class="title-row">${title}</div>
    <div class="tabs">${tabs.map(([t, on, id]) => `<span class="tab ${on ? 'on' : ''}" ${on ? '' : id ? `data-tab="${id}"` : 'data-locked'}>${t}</span>`).join('')}</div>`;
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
        <tr><th>新專案類型：</th><td><select id="ptype"><option value="ecn">Normal ECN（設計審查）</option><option value="dice">Inventory Audit（庫存盤點）</option><option value="poker">Supplier Quotation（德州撲克）</option></select></td></tr>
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
  $('#create').onclick = () => { const n = getName(); if (n) guard(() => createProject(n, $('#ptype').value)); };
  $('#open').onclick = () => {
    const n = getName(); if (!n) return;
    const c = codeEl.value.trim().toUpperCase().replace(/^PRJ-?/, '');
    if (c.length !== 4) return toast('料號格式：PRJ-XXXX');
    guard(() => openProject(c, n));
  };
}

function renderProject() {
  if (state.room.type === 'dice') return renderDice();
  if (state.room.type === 'poker') return renderPoker();
  const r = state.room, me = state.players.find((p) => p.uid === state.uid);
  const host = isHost();
  const myAlive = me && me.alive !== false;
  const voting = r.status === 'vote';
  const word = state.secret && state.secret.word;

  // 標題列：主持人的「動作」選單
  const actions = [];
  if (host && r.status === 'lobby') actions.push(['deal', `發布 ${ecn(1)}`, state.players.length < MIN_PLAYERS]);
  if (host && r.status === 'lobby') actions.push(['addbot', '新增機器人', state.players.filter(isBot).length >= MAX_BOTS]);
  if (host && r.status === 'lobby' && state.players.some(isBot)) actions.push(['rmbot', '移除機器人']);
  if (host && r.status === 'describe') actions.push(['startvote', `送出 ${ecn(r.round)} 簽核`]);
  if (host && r.status === 'end') actions.push(['reset', '重新開立專案']);
  actions.push(['invite', '複製邀請連結']);
  actions.push(['leave', '關閉專案']);
  const menu = `<span class="actmenu"><button class="btn sm" id="actbtn">動作 ▾</button>
    <span class="menu" id="menu" hidden>${actions.map(([id, t, dis]) => `<button data-act="${id}" ${dis ? 'disabled' : ''}>${t}</button>`).join('')}</span></span>`;
  const title = `${menu}${ICON.doc}<span class="obj-title">Normal ECN - PRJ-${esc(state.code)}${r.round ? ` / ${ecn(r.round)}` : ''}</span>
    <span class="state">${STATUS_TEXT[r.status] || r.status}</span>`;

  let html = chrome(['產品', '專案', `PRJ-${esc(state.code)}`], title,
    [['詳細資訊', false], ['執行計劃', false], ['流程', state.tab !== 'records', 'flow'], ['記錄', state.tab === 'records', 'records'],
      ['變更清單', false], ['受影響物件', false], ['簽核設定', false]]);
  if (state.tab === 'records') { renderRecords(html); return; }
  html += '<div class="sublinks"><a href="#sec-members">成員</a> | <a href="#sec-tasks">變更流程任務</a> | <a href="#sec-log">路由/處理記錄</a></div>';

  // 通知列
  html += botsOnlyNotice(r);
  if (!me && state.playersLoaded) {
    html += `<div class="notice warn joinbar">您尚未加入此專案。
      <input id="joinName" maxlength="20" placeholder="輸入您的名字" autocomplete="off" value="${esc(loadLocal('name'))}">
      <button class="btn" id="joinBtn">加入專案</button>
      <span class="muted">${r.status === 'lobby' ? '' : '專案審查中，加入後列為候補，下一局參加。'}</span></div>`;
  }
  if (r.status === 'lobby') {
    html += `<div class="notice">專案草稿中，目前 ${state.players.length} 位成員（至少 ${MIN_PLAYERS} 位）。${host ? '成員到齊後，請從「動作」選單發布 ECN。' : '請等候管理員發布 ECN。'}${host ? `<br>邀請連結：<a id="invitelink">${esc(inviteUrl())}</a>　<button class="btn xs" id="copyinvite">複製</button>` : ''}</div>`;
    if (host) {
      const n = state.players.length, maxK = Math.max(1, Math.floor((n - 1) / 2)), k = Math.min(r.undercoverCount || 1, maxK);
      const cat = r.category || 'all';
      const catOpts = [['all', '全部類別'], ...CATEGORIES.map((c) => [c.id, `${c.name}（${c.pairs.length}）`]), ['custom', '自訂題目']]
        .map(([v, t]) => `<option value="${v}" ${v === cat ? 'selected' : ''}>${t}</option>`).join('');
      html += `<div class="notice settings">
        <label>異常件數量：<select id="k">${Array.from({ length: maxK }, (_, i) =>
          `<option value="${i + 1}" ${i + 1 === k ? 'selected' : ''}>${i + 1}</option>`).join('')}</select>
          <span class="muted">（建議 ${defaultUndercoverCount(n)}）</span></label>
        <label>白板數量：<select id="blank" ${n < BLANK_MIN_PLAYERS ? 'disabled' : ''}>
          <option value="0">0</option><option value="1" ${n >= BLANK_MIN_PLAYERS && (r.blankCount || 0) > 0 ? 'selected' : ''}>1</option></select>
          <span class="muted">${n < BLANK_MIN_PLAYERS ? `（${BLANK_MIN_PLAYERS} 人以上才能加）` : ''}</span></label>
        <label>題目類別：<select id="cat">${catOpts}</select></label>
        ${cat === 'custom' ? `<span class="custom">
          <input id="customA" maxlength="20" placeholder="詞 A" autocomplete="off" value="${esc(state.customA || '')}">
          <input id="customB" maxlength="20" placeholder="詞 B" autocomplete="off" value="${esc(state.customB || '')}">
          <span class="muted">只存在您的瀏覽器，發布時隨機決定哪個給異常件</span></span>`
          : '<span class="muted">同一專案出過的題目不會重複</span>'}</div>`;
    }
  }
  if (r.status === 'describe') {
    const sp = currentSpeaker(r);
    let msg = `${ecn(r.round)} 設計審查中：${sp ? (sp.uid === state.uid ? '<b>輪到您</b>在「變更流程任務」的註解欄填寫零件說明（不要直接寫出名稱）。' : `等待 <b>${esc(sp.name)}</b> 填寫註解。`) : '全部註解已提交。'}`;
    if (r.lastOut) msg = `${ecn(r.round - 1)} 簽核結果：<b>${esc(r.lastOut.name)}</b> 已停用。` + msg;
    if (r.tie && r.tie.length) msg = `${ecn(r.round - 1)} 平票（${r.tie.map(esc).join('、')}），無成員停用。` + msg;
    if (r.noVote) msg = `${ecn(r.round - 1)} 全部棄權，無成員停用。` + msg;
    if (host) msg += '<span class="muted">（全部提交後自動送出簽核；口頭進行時可從「動作」選單手動送出）</span>';
    html += `<div class="notice">${msg}</div>`;
  }
  if (voting) {
    const alive = alivePlayers();
    const n = alive.filter((p) => p.voteRound === r.voteId && p.vote).length;
    html += `<div class="notice warn">${ecn(r.round)} 簽核中（${n} / ${alive.length}）。${myAlive ? '請在「變更流程任務」中您的任務列選擇投票對象。' : me && me.pending ? '您是候補成員，下一個專案開立時加入。' : '您的帳號已停用，無簽核權限。'}</div>`;
  }
  if (r.status === 'end' && r.result) {
    const civWin = r.result.winner === 'civilian';
    html += `<div class="notice ${civWin ? 'ok' : 'warn'}"><b>結案報告：${civWin ? '審查通過（平民勝）' : '異常件流出（臥底勝）'}</b>　
      標準件：<b>${esc(r.result.civilian)}</b>　異常件：<b>${esc(r.result.undercover)}</b>　
      異常件負責人：<b>${r.result.undercovers.map(esc).join('、')}</b>${(r.result.blanks || []).length ? `　規格待定（白板）：<b>${r.result.blanks.map(esc).join('、')}</b>` : ''}${(r.result.delta || []).length ? `<br>本局績效：${r.result.delta.slice().sort((a, b) => b.pts - a.pts).map((d) => `${esc(d.name)} +${d.pts}`).join('、')}　<a data-tab="records">查看累計績效 ›</a>` : ''}</div>`;
  }

  // 成員（樹狀）
  const isBlank = !!(state.secret && state.secret.blank);
  const secretCell = r.status === 'lobby' || (!word && !isBlank)
    ? '<span class="muted">尚未指派</span>'
    : isBlank ? '<span class="secret show">（規格待定）</span>'
    : `<span class="secret ${state.revealed ? 'show' : ''}">${state.revealed ? esc(word) : '●●●●●●'}</span><button class="btn xs" id="peek">檢視</button>`;
  const memberRows = state.players.map((p) => {
    const alive = p.alive !== false, mine = p.uid === state.uid;
    return `<tr class="${alive ? '' : 'off'}"><td class="cb"><input type="checkbox" tabindex="-1"></td><td class="ic">${ICON.user}</td>
      <td class="tree2">${esc(p.name)}${p.uid === r.host ? '（管理員）' : ''}${isBot(p) ? '（系統帳號）' : ''}</td>
      <td>${alive ? '啟用' : p.pending ? '候補（下一局）' : '已停用'}</td>
      <td>${mine ? secretCell : ''}</td><td class="muted">${mine ? '本人' : (host && r.status === 'lobby' && p.uid !== r.host ? `<button class="btn xs" data-remove="${esc(p.uid)}">移除</button>` : '')}</td></tr>`;
  }).join('');
  html += `<div id="sec-members">` + section('成員', '<select class="mini"><option>依角色顯示成員</option></select>', state.players.length + 1,
    `<div class="grid-wrap"><table class="grid"><thead><tr><th class="cb"><input type="checkbox" tabindex="-1"></th><th class="ic"></th>
      <th>角色/成員 ↑</th><th>狀況</th><th>描述</th><th>備註</th></tr></thead><tbody>
      <tr><td class="cb"><input type="checkbox" tabindex="-1"></td><td class="ic">${ICON.role}</td><td class="tree1">⊟ 設計審查小組</td><td></td><td></td><td></td></tr>
      ${memberRows}</tbody></table></div>
      <div class="sel-count">（ 已選取 0 個物件 ）</div>`) + '</div>';

  // 變更流程任務：每一輪一張 ECN，底下每位成員一列（註解＝描述，投票＝駁回）
  const speaker = r.status === 'describe' ? currentSpeaker(r) : null;
  const myNoteDone = me && (me.notes || {})[noteKey(r, r.round)];
  let taskBody = '', taskCount = 0;
  if (r.status === 'lobby') taskBody = '<tr><td></td><td colspan="10" class="muted">尚未發布變更單</td></tr>';
  for (let k = r.round; k >= 1 && r.status !== 'lobby'; k--) {
    const cur = k === r.round;
    const flow = `ECNForm_Workflow_PRJ-${esc(state.code)}_${ecn(k)}`;
    const people = cur ? speakOrder(r, k).concat(state.players.filter((p) => p.alive === false && !p.pending))
      : state.players.filter((p) => (p.notes || {})[noteKey(r, k)]);
    taskCount += people.length + 1;
    taskBody += `<tr class="grp"><td class="cb"><input type="checkbox" tabindex="-1"></td>
      <td class="tree1">⊟ ${ICON.doc}PRJ-${esc(state.code)}, Normal ECN - ${ecn(k)}</td><td></td><td></td><td></td><td></td><td></td><td></td><td>false</td>
      <td>${fmtTime((r.roundStarts || {})[k])}</td><td></td></tr>`;
    people.forEach((p, idx) => {
      const alive = p.alive !== false, mine = p.uid === state.uid;
      const note = (p.notes || {})[noteKey(r, k)];
      const isTurn = cur && speaker && speaker.uid === p.uid;
      const voted = cur && alive && p.voteRound === r.voteId && p.vote && r.status !== 'describe';
      let noteCell = note ? esc(note) : '';
      if (!note && isTurn) {
        noteCell = mine
          ? `<span class="noteedit"><input id="note" maxlength="100" placeholder="輪到您：輸入零件說明（勿寫出名稱）" autocomplete="off"><button class="btn xs" id="sendnote">送出</button></span>`
          : '<span class="muted">撰寫中…</span>';
      } else if (!note && cur && alive && r.status === 'describe') noteCell = '<span class="muted">等待中</span>';
      let vote = '';
      if (cur && r.status === 'vote' && alive) {
        if (mine) {
          const curVote = me.voteRound === r.voteId ? me.vote : '';
          vote = `<select id="vote"><option value="">— 選擇駁回對象 —</option><option value="abstain" ${curVote === 'abstain' ? 'selected' : ''}>棄權（Abstain）</option>${alivePlayers().filter((q) => q.uid !== state.uid)
            .map((q) => `<option value="${esc(q.uid)}" ${q.uid === curVote ? 'selected' : ''}>Reject ${esc(q.name)}</option>`).join('')}</select>`;
        } else vote = voted ? 'Submitted' : '';
      }
      let status = '執行中';
      if (!alive && (cur || !note)) status = '已終止';
      else if (!cur || r.status === 'end') status = '已完成';
      else if (r.status === 'describe') status = note ? '已完成' : isTurn ? '執行中' : '待處理';
      else if (r.status === 'vote') status = voted ? '已完成' : '執行中';
      const check = (cur && r.status === 'vote') ? (voted ? '✔' : '') : (note ? '✔' : '');
      taskBody += `<tr class="${alive || !cur ? '' : 'off'} ${isTurn ? 'turn' : ''}"><td class="cb"><input type="checkbox" tabindex="-1"></td>
        <td class="tree2">${ICON.task}Review${cur && r.status === 'describe' ? ` #${idx + 1}` : ''}</td><td>${check}</td><td>${esc(p.name)}</td>
        <td class="link">${flow}</td><td>${status}</td><td>${vote}</td><td class="note">${noteCell}</td><td>false</td>
        <td>${fmtTime((r.roundStarts || {})[k])}</td><td>${cur ? fmtTime(r.status === 'describe' ? (note ? p.notedAt : null) : (voted ? p.votedAt : null)) : ''}</td></tr>`;
    });
  }
  html += `<div id="sec-tasks">` + section('變更流程任務', '<select class="mini"><option>全部</option></select>', taskCount,
    `<div class="grid-wrap"><table class="grid tasks"><thead><tr><th class="cb"><input type="checkbox" tabindex="-1"></th>
      <th>變更物件/相關任務</th><th></th><th>工作負責人</th><th>流程</th><th>流程狀況</th><th>投票</th><th>註解</th><th>逾期</th><th>開始日期</th><th>完成日期</th></tr></thead>
      <tbody>${taskBody}</tbody></table></div>`) + '</div>';

  // 路由/處理記錄
  const log = (r.log || []).slice().reverse().map((l) =>
    `<tr><td class="nowrap">${fmtTime(l.t)}</td><td>${esc(l.text)}</td></tr>`).join('');
  html += `<div id="sec-log">` + section('路由/處理記錄', '', (r.log || []).length,
    `<div class="grid-wrap"><table class="grid"><thead><tr><th style="width:13em">時間</th><th>內容</th></tr></thead>
      <tbody>${log || '<tr><td colspan="2" class="muted">尚無紀錄</td></tr>'}</tbody></table></div>`) + '</div>';

  const hadNoteFocus = document.activeElement && document.activeElement.id === 'note';
  const ae = document.activeElement;
  const refocus = ae && ae.id && ae.tagName === 'INPUT' && $('#main').contains(ae) ? { id: ae.id, pos: ae.selectionStart || 0 } : null;
  $('#main').innerHTML = html;
  bindLocked();
  bindTabs();
  document.querySelectorAll('[data-collapse]').forEach((b) => {
    b.onclick = () => { toggleSection(b.dataset.collapse); render(); };
  });

  const peek = $('#peek');
  if (peek) peek.addEventListener('pointerdown', (e) => { e.preventDefault(); state.revealed = true; render(); });
  const noteEl = $('#note');
  if (noteEl) {
    const send = () => guard(() => submitNote(noteEl.value));
    $('#sendnote').onclick = send;
    noteEl.onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) send(); };
    if (state.noteDraft) noteEl.value = state.noteDraft;
    noteEl.oninput = () => { state.noteDraft = noteEl.value; };
    if (hadNoteFocus || !('ontouchstart' in window)) { noteEl.focus(); noteEl.setSelectionRange(noteEl.value.length, noteEl.value.length); }
  } else state.noteDraft = '';
  document.querySelectorAll('[data-remove]').forEach((b) => {
    b.onclick = () => {
      const who = state.players.find((p) => p.uid === b.dataset.remove);
      if (who && confirm(`確定要把「${who.name}」移出專案嗎？`)) guard(() => hostRemovePlayer(who.uid));
    };
  });
  const joinBtn = $('#joinBtn');
  if (joinBtn) {
    const go = () => guard(() => joinFromLink($('#joinName').value));
    joinBtn.onclick = go;
    $('#joinName').onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) go(); };
  }
  const ci = $('#copyinvite');
  if (ci) ci.onclick = () => copyInvite();
  const il = $('#invitelink');
  if (il) il.onclick = () => copyInvite();
  const voteSel = $('#vote');
  if (voteSel) voteSel.onchange = () => { if (voteSel.value) guard(() => castVote(voteSel.value)); };
  const kSel = $('#k');
  if (kSel) kSel.onchange = () => guard(() => store.updateRoom(state.code, { undercoverCount: Number(kSel.value) }));
  const blankSel = $('#blank');
  if (blankSel) blankSel.onchange = () => guard(() => store.updateRoom(state.code, { blankCount: Number(blankSel.value) }));
  const catSel = $('#cat');
  if (catSel) catSel.onchange = () => guard(() => store.updateRoom(state.code, { category: catSel.value }));
  for (const id of ['customA', 'customB']) {
    const el = $('#' + id);
    if (el) el.oninput = () => { state[id] = el.value; };
  }
  // 別人加入等原因重畫頁面時，把游標放回原本的輸入框
  if (refocus) {
    const el = document.getElementById(refocus.id);
    if (el && el.id !== 'note') { el.focus(); try { el.setSelectionRange(refocus.pos, refocus.pos); } catch { /* select 沒有游標 */ } }
  }
  $('#actbtn').onclick = (e) => { e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; };
  const acts = ACTS;
  document.querySelectorAll('[data-act]').forEach((b) => {
    b.onclick = () => { $('#menu').hidden = true; guard(acts[b.dataset.act]); };
  });
}


// ======================= 庫存盤點（吹牛骰子） =======================
// 點數＝料號 P-01～P-06；骰子＝自己的保密庫存表；喊數量＝申報；抓＝發起稽核；少一顆＝配額 -1。
// 主持人的瀏覽器負責擲骰（寫進每個人的 secrets）、處理申報、算稽核結果、操作機器人。
const DICE_STATUS = { lobby: '草稿', bidding: '盤點中', reveal: '稽核結果', end: '已結案' };
const pad3 = (n) => String(n).padStart(3, '0');
const diceTotal = (r) => Object.values(r.counts || {}).reduce((a, b) => a + b, 0);
const faceCounts = (dice) => FACES.map((f) => (dice || []).filter((d) => d === f).length);

async function ensureDiceData() {
  const r = state.room;
  if (!state.hostData || !state.hostData.dice || state.hostData.gameId !== r.gameId || state.hostData.round !== r.round) {
    const hd = await store.getHostData(state.code);
    if (hd) state.hostData = hd;
  }
  return state.hostData || { dice: {} };
}

// 開新回合：替還有配額的人擲骰，寫進各自的保密資料
async function diceNewRound(base, starter, extra = {}) {
  const counts = extra.counts || base.counts || {};
  const order = extra.order || base.order || [];
  const gameId = extra.gameId || base.gameId;
  const round = (base.round || 0) + 1;
  const dice = {};
  for (const u of order) {
    dice[u] = (counts[u] || 0) > 0 ? rollDice(counts[u]) : [];
    await store.setSecret(state.code, u, { dice: dice[u] });
  }
  state.hostData = { dice, gameId, round };
  await store.setHostData(state.code, state.hostData);
  await store.updateRoom(state.code, {
    ...extra, status: 'bidding', round, turn: starter, bid: null, bids: [], onesCalled: false,
    seq: (base.seq || 0) + 1, reveal: null, roundStartedAt: Date.now(),
  });
}

async function diceStart() {
  const r = state.room;
  if (!isHost() || r.status !== 'lobby') return;
  if (state.players.length < 2) return toast('至少要 2 位成員才能開始盤點');
  const order = state.players.map((p) => p.uid);
  const counts = Object.fromEntries(order.map((u) => [u, r.startDice || 5]));
  for (const p of state.players) await store.setPlayer(state.code, p.uid, { alive: true, pending: false });
  const gameId = (r.gameId || 0) + 1;
  await diceNewRound({ ...r, round: 0 }, order[0], {
    order, counts, gameId, result: null,
    log: logLine(`盤點作業開始：${order.length} 位成員，每人配額 ${r.startDice || 5} 件${r.wild ? '，P-01 為萬用料號' : ''}`),
  });
}

async function diceNext() {
  const r = state.room;
  if (!isHost() || r.status !== 'reveal' || !r.reveal) return;
  const loser = r.reveal.loser;
  const starter = (r.counts[loser] || 0) > 0 ? loser : nextTurn(r.order, r.counts, loser);
  await diceNewRound(r, starter);
}

async function diceReset(msg = '專案重新開立，等待成員加入') {
  const r = state.room;
  if (!isHost()) return;
  for (const p of state.players) await store.setPlayer(state.code, p.uid, { alive: true, pending: false });
  await store.updateRoom(state.code, {
    status: 'lobby', round: 0, counts: {}, order: [], turn: null, bid: null, bids: [], reveal: null, result: null,
    log: logLine(msg),
  });
}

// 主持人處理一個申報或稽核（真人送來的 action，或機器人的決定）
async function diceApply(uid, a) {
  const r = state.room;
  if (r.status !== 'bidding' || r.turn !== uid || a.seq !== r.seq) return;
  const total = diceTotal(r);
  if (a.type === 'bid') {
    if (!isValidBid(r.bid, a.qty, a.face, total)) return;
    const name = nameOf(uid);
    await store.updateRoom(state.code, {
      bid: { qty: a.qty, face: a.face, by: uid, name },
      bids: [...(r.bids || []), { name, qty: a.qty, face: a.face }],
      onesCalled: !!r.onesCalled || a.face === 1,
      turn: nextTurn(r.order, r.counts, uid),
      seq: r.seq + 1,
    });
    return;
  }
  if (a.type !== 'challenge' || !r.bid) return;
  const hd = await ensureDiceData();
  const wildActive = onesWild(r.wild, r.onesCalled);
  let actual = 0;
  for (const u of r.order) actual += countFace(hd.dice[u] || [], r.bid.face, wildActive);
  const loser = actual < r.bid.qty ? r.bid.by : uid;
  const counts = { ...r.counts, [loser]: Math.max(0, (r.counts[loser] || 0) - 1) };
  const inRound = r.order.filter((u) => (r.counts[u] || 0) > 0);
  const reveal = {
    bid: r.bid, challenger: uid, challengerName: nameOf(uid), actual, wildActive, loser, loserName: nameOf(loser),
    rows: inRound.map((u) => ({ uid: u, name: nameOf(u), dice: hd.dice[u] || [] })),
  };
  const line = `R-${pad3(r.round)} ${nameOf(uid)} 發起稽核：申報 ${partName(r.bid.face)} 至少 ${r.bid.qty} 件，實際 ${actual} 件，${nameOf(loser)} 配額 -1`;
  const alive = r.order.filter((u) => counts[u] > 0);
  if (alive.length <= 1) {
    const w = alive[0];
    // 計分：勝出者 +3；所有參與者場次 +1
    const scores = { ...(r.scores || {}) };
    for (const u of r.order) {
      const prev = scores[u] || { points: 0, wins: 0, games: 0 };
      scores[u] = { name: nameOf(u), points: prev.points + (u === w ? 3 : 0), wins: prev.wins + (u === w ? 1 : 0), games: prev.games + 1 };
    }
    await store.updateRoom(state.code, {
      status: 'end', counts, reveal, scores, seq: r.seq + 1, result: { winner: w, winnerName: nameOf(w) },
      log: logLine(`${line}；盤點結案，${nameOf(w)} 勝出`),
    });
  } else {
    await store.updateRoom(state.code, { status: 'reveal', counts, reveal, seq: r.seq + 1, log: logLine(line) });
  }
}

async function diceBotAct(uid, seq) {
  const r = state.room;
  if (!isHost() || r.status !== 'bidding' || r.turn !== uid || r.seq !== seq) return;
  const hd = await ensureDiceData();
  const d = botDecide({ myDice: hd.dice[uid] || [], prev: r.bid, totalDice: diceTotal(r), wild: r.wild, onesCalled: r.onesCalled });
  await diceApply(uid, { ...d, seq });
}

async function diceAutomation() {
  const r = state.room;
  if (r.status === 'bidding' && r.turn) {
    const tag = `${r.gameId}-${r.seq}`;
    const tp = state.players.find((p) => p.uid === r.turn);
    if (tp && isBot(tp)) { scheduleBot(`dice-${tag}`, () => diceBotAct(tp.uid, r.seq)); return; }
    const a = tp && tp.action;
    if (a && a.seq === r.seq && state.diceApplied !== tag) {
      state.diceApplied = tag;
      await diceApply(tp.uid, a);
    }
    return;
  }
  if (r.status === 'reveal') {
    // 稽核結果停留 8 秒讓大家看清楚，再自動進入下一回合（主持人也可以手動）
    const tag = `dice-next-${r.gameId}-${r.round}`;
    state.botTimers = state.botTimers || {};
    if (!state.botTimers[tag]) state.botTimers[tag] = setTimeout(() => guardBot(diceNext), 8000);
  }
}

// 玩家送出申報／稽核：寫進自己的 action，由主持人處理
async function diceSubmit(type) {
  const r = state.room;
  if (r.status !== 'bidding' || r.turn !== state.uid) return;
  if (type === 'challenge') {
    if (!r.bid) return toast('目前還沒有人申報');
    await store.setPlayer(state.code, state.uid, { action: { seq: r.seq, type: 'challenge' } });
    return;
  }
  const qty = Number($('#bidQty').value), face = Number($('#bidFace').value);
  if (!isValidBid(r.bid, qty, face, diceTotal(r))) {
    return toast(r.bid ? '申報必須比目前大：數量更多，或同數量但料號編號更大' : `數量要在 1～${diceTotal(r)} 件之間`);
  }
  state.bidDraft = null;
  await store.setPlayer(state.code, state.uid, { action: { seq: r.seq, type: 'bid', qty, face } });
}

function renderDice() {
  const r = state.room, me = state.players.find((p) => p.uid === state.uid);
  const host = isHost();
  const total = diceTotal(r);
  const wildActive = onesWild(r.wild, r.onesCalled);

  const actions = [];
  if (host && r.status === 'lobby') {
    actions.push(['dstart', '開始盤點', state.players.length < 2]);
    actions.push(['addbot', '新增機器人', state.players.filter(isBot).length >= MAX_BOTS]);
    if (state.players.some(isBot)) actions.push(['rmbot', '移除機器人']);
  }
  if (host && r.status === 'reveal') actions.push(['dnext', '進入下一回合']);
  if (host && r.status === 'end') actions.push(['dreset', '重新開立專案']);
  actions.push(['invite', '複製邀請連結']);
  actions.push(['leave', '關閉專案']);
  const menu = `<span class="actmenu"><button class="btn sm" id="actbtn">動作 ▾</button>
    <span class="menu" id="menu" hidden>${actions.map(([id, t, dis]) => `<button data-act="${id}" ${dis ? 'disabled' : ''}>${t}</button>`).join('')}</span></span>`;
  const title = `${menu}${ICON.doc}<span class="obj-title">Inventory Audit - PRJ-${esc(state.code)}${r.round ? ` / R-${pad3(r.round)}` : ''}</span>
    <span class="state">${DICE_STATUS[r.status] || r.status}</span>`;
  let html = chrome(['產品', '庫存管理', `PRJ-${esc(state.code)}`], title,
    [['詳細資訊', false], ['盤點計劃', false], ['流程', state.tab !== 'records', 'flow'], ['記錄', state.tab === 'records', 'records'],
      ['庫存清單', false], ['稽核設定', false]]);
  if (state.tab === 'records') { renderRecords(html); return; }
  html += '<div class="sublinks"><a href="#sec-inv">我的庫存</a> | <a href="#sec-bids">申報紀錄</a> | <a href="#sec-members">盤點成員</a> | <a href="#sec-log">路由/處理記錄</a></div>';

  if (!me && state.playersLoaded) {
    html += `<div class="notice warn joinbar">您尚未加入此專案。
      <input id="joinName" maxlength="20" placeholder="輸入您的名字" autocomplete="off" value="${esc(loadLocal('name'))}">
      <button class="btn" id="joinBtn">加入專案</button>
      <span class="muted">${r.status === 'lobby' ? '' : '盤點進行中，加入後列為候補，下一局參加。'}</span></div>`;
  }

  // ---- 狀態提示 ----
  html += botsOnlyNotice(r);
  const bidText = (b) => `${partName(b.face)} 至少 ${b.qty} 件`;
  if (r.status === 'lobby') {
    html += `<div class="notice">專案草稿中，目前 ${state.players.length} 位成員（至少 2 位）。${host ? '成員到齊後，請從「動作」選單開始盤點。' : '請等候管理員開始盤點。'}
      ${host ? `<br>邀請連結：<a id="invitelink">${esc(inviteUrl())}</a>　<button class="btn xs" id="copyinvite">複製</button>` : ''}</div>`;
    if (host) {
      html += `<div class="notice settings">
        <label>每人初始配額：<select id="startDice">${[3, 4, 5].map((n) => `<option value="${n}" ${n === (r.startDice || 5) ? 'selected' : ''}>${n} 件</option>`).join('')}</select></label>
        <label>萬用料號 P-01：<select id="wild"><option value="1" ${r.wild ? 'selected' : ''}>啟用</option><option value="0" ${r.wild ? '' : 'selected'}>不啟用</option></select></label>
        <span class="muted">P-01 可抵任何料號；有人申報 P-01 後，該回合失效</span></div>`;
    }
  }
  if (r.status === 'bidding') {
    const turnName = nameOf(r.turn);
    const cur = r.bid ? `目前申報：<b>${bidText(r.bid)}</b>（${esc(r.bid.name)}）` : '本回合尚無申報';
    const wildTip = r.wild ? (wildActive ? '　P-01 萬用中' : '　P-01 本回合已失效') : '';
    if (r.turn === state.uid) {
      const def = state.bidDraft || minRaise(r.bid, r.bid ? r.bid.face : 2);
      html += `<div class="notice warn bidbar"><b>輪到您申報。</b>${cur}。全廠共 ${total} 件。${wildTip}<br>
        <label>料號 <select id="bidFace">${FACES.map((f) => `<option value="${f}" ${f === def.face ? 'selected' : ''}>${partName(f)}</option>`).join('')}</select></label>
        <label>至少 <input id="bidQty" type="number" min="1" max="${total}" value="${Math.min(def.qty, total)}"> 件</label>
        <button class="btn" id="bidBtn">申報</button>
        ${r.bid ? '<button class="btn" id="chalBtn">發起稽核</button>' : ''}</div>`;
    } else {
      html += `<div class="notice">R-${pad3(r.round)} 盤點中：等待 <b>${esc(turnName)}</b> 申報。${cur}。全廠共 ${total} 件。${wildTip}</div>`;
    }
  }
  if ((r.status === 'reveal' || r.status === 'end') && r.reveal) {
    const v = r.reveal;
    const bidderLost = v.loser === v.bid.by;
    html += `<div class="notice ${bidderLost ? 'warn' : 'ok'}"><b>稽核結果：</b>${esc(v.challengerName)} 稽核「${esc(v.bid.name)}：${bidText(v.bid)}」，
      實際 <b>${v.actual}</b> 件${v.wildActive && v.bid.face !== 1 ? '（含萬用 P-01）' : ''}。
      ${bidderLost ? '申報不實' : '申報屬實'}，<b>${esc(v.loserName)}</b> 配額 -1。
      ${r.status === 'reveal' ? '<span class="muted">（數秒後自動進入下一回合）</span>' : ''}</div>`;
    if (r.status === 'end' && r.result) {
      html += `<div class="notice ok"><b>盤點結案：${esc(r.result.winnerName)} 勝出</b>（績效 +3）　<a data-tab="records">查看累計績效 ›</a></div>`;
    }
    const hl = (f) => f === v.bid.face || (v.wildActive && f === 1 && v.bid.face !== 1);
    const rows = v.rows.map((x) => {
      const fc = faceCounts(x.dice);
      const hit = countFace(x.dice, v.bid.face, v.wildActive);
      return `<tr><td class="cb"><input type="checkbox" tabindex="-1"></td><td>${ICON.user}${esc(x.name)}</td>
        ${fc.map((n, i) => `<td class="${hl(i + 1) ? 'hit' : ''}">${n || ''}</td>`).join('')}<td><b>${hit}</b></td></tr>`;
    }).join('');
    html += section('稽核明細', '', v.rows.length, `<div class="grid-wrap"><table class="grid"><thead><tr><th class="cb"><input type="checkbox" tabindex="-1"></th>
      <th>成員</th>${FACES.map((f) => `<th class="${hl(f) ? 'hit' : ''}">${partName(f)}</th>`).join('')}<th>計入 ${partName(v.bid.face)}</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`);
  }

  // ---- 我的庫存表 ----
  const myDice = (state.secret && state.secret.dice) || [];
  if (r.status === 'bidding' && myDice.length) {
    const fc = faceCounts(myDice);
    const cells = fc.map((n, i) => `<td class="${wildActive && i === 0 ? 'hit' : ''}">${state.revealed ? (n || '') : '●'}</td>`).join('');
    html += `<div id="sec-inv">` + section('我的庫存表', '<button class="btn xs" id="peek">按住檢視</button>', myDice.length,
      `<div class="grid-wrap"><table class="grid"><thead><tr><th>料號</th>${FACES.map((f) => `<th>${partName(f)}${f === 1 && wildActive ? '（萬用）' : ''}</th>`).join('')}<th>合計</th></tr></thead>
        <tbody><tr><td>庫存數量</td>${cells}<td>${myDice.length}</td></tr></tbody></table></div>`) + '</div>';
  }

  // ---- 申報紀錄 ----
  if (r.status !== 'lobby') {
    const bids = (r.bids || []).map((b, i) => `<tr><td class="cb"><input type="checkbox" tabindex="-1"></td><td>${i + 1}</td><td>${esc(b.name)}</td><td>${bidText(b)}</td></tr>`).join('');
    html += `<div id="sec-bids">` + section(`申報紀錄 R-${pad3(r.round)}`, '', (r.bids || []).length,
      `<div class="grid-wrap"><table class="grid"><thead><tr><th class="cb"><input type="checkbox" tabindex="-1"></th><th style="width:4em">序號</th><th>申報人</th><th>申報內容</th></tr></thead>
      <tbody>${bids || '<tr><td></td><td colspan="3" class="muted">本回合尚無申報</td></tr>'}</tbody></table></div>`) + '</div>';
  }

  // ---- 盤點成員 ----
  const order = r.order && r.order.length ? r.order : state.players.map((p) => p.uid);
  const known = new Set(order);
  const list = order.map((u) => state.players.find((p) => p.uid === u) || { uid: u, name: nameOf(u) })
    .concat(state.players.filter((p) => !known.has(p.uid)));
  const memberRows = list.map((p) => {
    const inGame = r.status !== 'lobby' && known.has(p.uid);
    const cnt = r.status === 'lobby' ? (r.startDice || 5) : (r.counts || {})[p.uid] || 0;
    let st = '待命';
    if (r.status !== 'lobby') st = !inGame ? '候補（下一局）' : cnt === 0 ? '已停用' : r.turn === p.uid && r.status === 'bidding' ? '申報中' : '盤點中';
    const mine = p.uid === state.uid;
    const rm = host && r.status === 'lobby' && p.uid !== r.host ? `<button class="btn xs" data-remove="${esc(p.uid)}">移除</button>` : '';
    return `<tr class="${inGame && cnt === 0 ? 'off' : ''} ${r.status === 'bidding' && r.turn === p.uid ? 'turn' : ''}"><td class="cb"><input type="checkbox" tabindex="-1"></td>
      <td class="ic">${ICON.user}</td><td>${esc(p.name)}${p.uid === r.host ? '（管理員）' : ''}${p.uid.startsWith('bot-') ? '（系統帳號）' : ''}</td>
      <td>${inGame || r.status === 'lobby' ? `${cnt} 件` : '—'}</td><td>${st}</td><td class="muted">${mine ? '本人' : rm}</td></tr>`;
  }).join('');
  html += `<div id="sec-members">` + section('盤點成員', '', list.length,
    `<div class="grid-wrap"><table class="grid"><thead><tr><th class="cb"><input type="checkbox" tabindex="-1"></th><th class="ic"></th>
      <th>成員</th><th>庫存配額</th><th>狀態</th><th>備註</th></tr></thead><tbody>${memberRows}</tbody></table></div>`) + '</div>';

  // ---- 路由/處理記錄 ----
  const log = (r.log || []).slice().reverse().map((l) => `<tr><td class="nowrap">${fmtTime(l.t)}</td><td>${esc(l.text)}</td></tr>`).join('');
  html += `<div id="sec-log">` + section('路由/處理記錄', '', (r.log || []).length,
    `<div class="grid-wrap"><table class="grid"><thead><tr><th style="width:13em">時間</th><th>內容</th></tr></thead>
      <tbody>${log || '<tr><td colspan="2" class="muted">尚無紀錄</td></tr>'}</tbody></table></div>`) + '</div>';

  $('#main').innerHTML = html;
  bindShared();
  const sd = $('#startDice');
  if (sd) sd.onchange = () => guard(() => store.updateRoom(state.code, { startDice: Number(sd.value) }));
  const wd = $('#wild');
  if (wd) wd.onchange = () => guard(() => store.updateRoom(state.code, { wild: wd.value === '1' }));
  const bf = $('#bidFace'), bq = $('#bidQty');
  if (bf && bq) {
    const keep = () => { state.bidDraft = { face: Number(bf.value), qty: Number(bq.value) }; };
    bf.onchange = () => { const m = minRaise(r.bid, Number(bf.value)); if (Number(bq.value) < m.qty) bq.value = m.qty; keep(); };
    bq.oninput = keep;
    bq.onkeydown = (e) => { if (e.key === 'Enter') guard(() => diceSubmit('bid')); };
    $('#bidBtn').onclick = () => guard(() => diceSubmit('bid'));
  }
  const cb = $('#chalBtn');
  if (cb) cb.onclick = () => guard(() => diceSubmit('challenge'));
}

// 兩種專案共用的綁定：頁籤、收合、檢視、移除、加入、邀請、動作選單
function bindShared() {
  bindLocked();
  bindTabs();
  document.querySelectorAll('[data-collapse]').forEach((b) => {
    b.onclick = () => { toggleSection(b.dataset.collapse); render(); };
  });
  const peek = $('#peek');
  if (peek) peek.addEventListener('pointerdown', (e) => { e.preventDefault(); state.revealed = true; render(); });
  document.querySelectorAll('[data-remove]').forEach((b) => {
    b.onclick = () => {
      const who = state.players.find((p) => p.uid === b.dataset.remove);
      if (who && confirm(`確定要把「${who.name}」移出專案嗎？`)) guard(() => hostRemovePlayer(who.uid));
    };
  });
  const joinBtn = $('#joinBtn');
  if (joinBtn) {
    const go = () => guard(() => joinFromLink($('#joinName').value));
    joinBtn.onclick = go;
    $('#joinName').onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) go(); };
  }
  const ci = $('#copyinvite');
  if (ci) ci.onclick = () => copyInvite();
  const il = $('#invitelink');
  if (il) il.onclick = () => copyInvite();
  $('#actbtn').onclick = (e) => { e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; };
  document.querySelectorAll('[data-act]').forEach((b) => {
    b.onclick = () => { $('#menu').hidden = true; guard(ACTS[b.dataset.act]); };
  });
}


// ======================= 德州撲克（Supplier Quotation） =======================
// 主持人的瀏覽器負責洗牌發牌（手牌寫進各自的 secrets，牌堆放主持人資料）、處理行動、比牌、分池。
const POKER_STATUS = { lobby: '草稿', betting: '進行中', showdown: '本手結果', end: '已結案' };
const STREETS = ['翻牌前', '翻牌', '轉牌', '河牌'];
const sumVals = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0);
const cardHtml = (c) => `<span class="card ${isRedSuit(c) ? 'red' : ''}">${cardText(c)}</span>`;
const inHandOf = (r) => r.inHand || [];
const canAct = (r, u) => inHandOf(r).includes(u) && !(r.folded || {})[u] && !(r.allin || {})[u];

// 下一個需要行動的人：還能行動，而且這輪還沒動過或下注不夠
function nextActor(r, fromUid) {
  const order = r.order || [];
  const n = order.length;
  const start = order.indexOf(fromUid);
  for (let k = 1; k <= n; k++) {
    const u = order[(start + k + n) % n];
    if (canAct(r, u) && (!(r.acted || {})[u] || ((r.bets || {})[u] || 0) < (r.currentBet || 0))) return u;
  }
  return null;
}

async function ensurePokerData() {
  const r = state.room;
  if (!state.hostData || !state.hostData.holes || state.hostData.gameId !== r.gameId || state.hostData.round !== r.round) {
    const hd = await store.getHostData(state.code);
    if (hd) state.hostData = hd;
  }
  return state.hostData || { holes: {}, deck: [] };
}

async function pokerStart() {
  const r = state.room;
  if (!isHost() || r.status !== 'lobby') return;
  if (state.players.length < 2) return toast('至少要 2 位成員');
  const order = state.players.map((p) => p.uid);
  const stacks = Object.fromEntries(order.map((u) => [u, r.startChips || 1000]));
  for (const p of state.players) await store.setPlayer(state.code, p.uid, { alive: true, pending: false });
  await pokerNewHand({ ...r, order, stacks, round: 0, dealer: null }, {
    order, stacks, gameId: (r.gameId || 0) + 1, result: null,
    log: logLine(`開始：${order.length} 位成員，每人 ${r.startChips || 1000} 籌碼，盲注 ${r.sb || 10}/${r.bb || 20}`),
  });
}

async function pokerNewHand(base, extra = {}) {
  const order = base.order, stacks = { ...base.stacks };
  const alive = order.filter((u) => stacks[u] > 0);
  const dealer = base.dealer ? nextTurn(order, stacks, base.dealer) : alive[0];
  const sbU = alive.length === 2 ? dealer : nextTurn(order, stacks, dealer);
  const bbU = nextTurn(order, stacks, sbU);
  const deck = newDeck();
  const holes = {};
  for (const u of order) {
    holes[u] = stacks[u] > 0 ? [deck.pop(), deck.pop()] : [];
    await store.setSecret(state.code, u, { hole: holes[u] });
  }
  const round = (base.round || 0) + 1;
  const gameId = extra.gameId || base.gameId;
  state.hostData = { holes, deck, gameId, round };
  await store.setHostData(state.code, state.hostData);
  const bets = {}, contrib = {}, allin = {};
  const handLog = [];
  const post = (u, amt, label) => {
    const put = Math.min(amt, stacks[u]);
    stacks[u] -= put; bets[u] = put; contrib[u] = put;
    if (stacks[u] === 0) allin[u] = true;
    handLog.push(`${nameOf(u)} ${label} ${put}`);
  };
  post(sbU, base.sb || 10, '小盲');
  post(bbU, base.bb || 20, '大盲');
  const r2 = {
    ...base, ...extra, stacks, bets, contrib, allin, folded: {}, acted: {}, inHand: alive, dealer, sbU, bbU,
    currentBet: Math.max(bets[sbU] || 0, bets[bbU] || 0), minRaise: base.bb || 20, street: 0, board: [],
  };
  // 翻牌前：兩人時由莊家（小盲）先動，否則大盲的下一位
  const turn = nextActor(r2, bbU);
  await store.updateRoom(state.code, {
    ...extra, status: 'betting', round, dealer, sbU, bbU, stacks, bets, contrib, allin, folded: {}, acted: {},
    inHand: alive, board: [], street: 0, currentBet: r2.currentBet, minRaise: r2.minRaise, turn,
    seq: (base.seq || 0) + 1, turnStartedAt: Date.now(), showdown: null, handLog,
  });
}

// 處理一個行動（真人送來的 action、機器人或逾時）
async function pokerApply(uid, a) {
  const r = state.room;
  if (r.status !== 'betting' || r.turn !== uid || a.seq !== r.seq) return;
  const stacks = { ...r.stacks }, bets = { ...r.bets }, contrib = { ...r.contrib };
  const folded = { ...r.folded }, allin = { ...r.allin };
  let acted = { ...r.acted };
  let { currentBet, minRaise } = r;
  const mine = bets[uid] || 0, stack = stacks[uid] || 0;
  const toCall = Math.max(0, currentBet - mine);
  const put = (amt) => { stacks[uid] -= amt; bets[uid] = mine + amt; contrib[uid] = (contrib[uid] || 0) + amt; if (stacks[uid] === 0) allin[uid] = true; };
  let line;
  let type = a.type;
  if (type === 'allin') {
    const to = mine + stack;
    if (to > currentBet) { type = 'raise'; a = { ...a, to }; } else type = 'call';
  }
  if (type === 'fold') { folded[uid] = true; line = ACTION_NAMES.fold; }
  else if (type === 'check') { if (toCall > 0) return; line = ACTION_NAMES.check; }
  else if (type === 'call') { const amt = Math.min(toCall, stack); if (amt <= 0) return; put(amt); line = `${ACTION_NAMES.call} ${amt}${allin[uid] ? '（全下）' : ''}`; }
  else if (type === 'raise') {
    const to = Math.floor(a.to);
    const allIn = to === mine + stack;
    if (!(to > currentBet) || to - mine > stack || (to < currentBet + minRaise && !allIn)) return;
    if (to - currentBet >= minRaise) minRaise = to - currentBet;
    currentBet = to;
    acted = {}; // 有人加注，其他人要重新表態
    put(to - mine);
    line = `${ACTION_NAMES.raise}到 ${to}${allin[uid] ? '（全下）' : ''}`;
  } else return;
  acted[uid] = true;
  const handLog = [...(r.handLog || []), `${STREETS[r.street]}｜${nameOf(uid)} ${line}`];
  const r2 = { ...r, stacks, bets, contrib, folded, allin, acted, currentBet, minRaise, handLog };
  const contenders = inHandOf(r2).filter((u) => !folded[u]);
  if (contenders.length === 1) return pokerFinishHand(r2, contenders[0]);
  const next = nextActor(r2, uid);
  if (next) {
    await store.updateRoom(state.code, { stacks, bets, contrib, folded, allin, acted, currentBet, minRaise, handLog, turn: next, seq: r.seq + 1, turnStartedAt: Date.now() });
  } else {
    await pokerAdvance(r2);
  }
}

// 一輪下注結束：發下一條街；如果最多只剩一人能動，直接把牌發完攤牌
async function pokerAdvance(r) {
  const hd = await ensurePokerData();
  const deck = [...hd.deck];
  let board = [...(r.board || [])];
  let street = r.street;
  const reset = { bets: {}, currentBet: 0, minRaise: r.bb || 20, acted: {} };
  for (;;) {
    if (street >= 3) {
      state.hostData = { ...hd, deck };
      await store.setHostData(state.code, state.hostData);
      return pokerShowdown({ ...r, ...reset, board, street: 3 });
    }
    street += 1;
    const n = street === 1 ? 3 : 1;
    for (let i = 0; i < n; i++) board.push(deck.pop());
    const r2 = { ...r, ...reset, board, street };
    const actors = inHandOf(r2).filter((u) => canAct(r2, u));
    if (actors.length >= 2) {
      state.hostData = { ...hd, deck };
      await store.setHostData(state.code, state.hostData);
      const turn = nextActor(r2, r.dealer);
      await store.updateRoom(state.code, {
        ...reset, board, street, turn, seq: r.seq + 1, turnStartedAt: Date.now(),
        stacks: r.stacks, contrib: r.contrib, folded: r.folded, allin: r.allin, handLog: r.handLog,
      });
      return;
    }
  }
}

async function pokerShowdown(r) {
  const hd = await ensurePokerData();
  const contenders = inHandOf(r).filter((u) => !r.folded[u]);
  const scoreOf = Object.fromEntries(contenders.map((u) => [u, evaluate([...hd.holes[u], ...r.board])]));
  const pots = buildPots(r.contrib, r.folded);
  const won = {};
  const order = r.order;
  // 除不盡的籌碼給莊家左手邊最近的贏家
  const seatAfterDealer = (u) => (order.indexOf(u) - order.indexOf(r.dealer) + order.length) % order.length || order.length;
  for (const pot of pots) {
    let best = null, winners = [];
    for (const u of pot.eligible) {
      const c = best ? compareHands(scoreOf[u], best) : 1;
      if (c > 0) { best = scoreOf[u]; winners = [u]; } else if (c === 0) winners.push(u);
    }
    winners.sort((a, b) => seatAfterDealer(a) - seatAfterDealer(b));
    const share = Math.floor(pot.amount / winners.length);
    winners.forEach((u, i) => { won[u] = (won[u] || 0) + share + (i === 0 ? pot.amount - share * winners.length : 0); });
  }
  const stacks = { ...r.stacks };
  for (const [u, amt] of Object.entries(won)) stacks[u] += amt;
  const rows = contenders.map((u) => ({ uid: u, name: nameOf(u), hole: hd.holes[u], hand: HAND_NAMES[scoreOf[u][0]], won: won[u] || 0 }));
  const winText = Object.entries(won).map(([u, a]) => `${nameOf(u)} +${a}`).join('、');
  await pokerEndHand(r, stacks, { rows, board: r.board, pot: sumVals(r.contrib), opened: true }, `Q-${pad3(r.round)} 攤牌：${winText}`);
}

// 其他人都棄牌：剩下的人直接拿走全部，不開牌
async function pokerFinishHand(r, winner) {
  const pot = sumVals(r.contrib);
  const stacks = { ...r.stacks, [winner]: r.stacks[winner] + pot };
  await pokerEndHand(r, stacks, { rows: [{ uid: winner, name: nameOf(winner), hole: [], hand: '其他人棄牌', won: pot }], board: r.board || [], pot, opened: false },
    `Q-${pad3(r.round)} 其他人棄牌：${nameOf(winner)} +${pot}`);
}

async function pokerEndHand(r, stacks, showdown, line) {
  const alive = r.order.filter((u) => stacks[u] > 0);
  const common = { stacks, showdown, bets: {}, turn: null, seq: r.seq + 1, folded: r.folded, contrib: r.contrib, allin: r.allin, handLog: r.handLog, board: showdown.board };
  if (alive.length <= 1) {
    const w = alive[0];
    const scores = { ...(r.scores || {}) };
    for (const u of r.order) {
      const prev = scores[u] || { points: 0, wins: 0, games: 0 };
      scores[u] = { name: nameOf(u), points: prev.points + (u === w ? 3 : 0), wins: prev.wins + (u === w ? 1 : 0), games: prev.games + 1 };
    }
    await store.updateRoom(state.code, { ...common, status: 'end', scores, result: { winner: w, winnerName: nameOf(w) }, log: logLine(`${line}；${nameOf(w)} 贏得所有籌碼`) });
  } else {
    await store.updateRoom(state.code, { ...common, status: 'showdown', log: logLine(line) });
  }
}

async function pokerNextHand() {
  const r = state.room;
  if (!isHost() || r.status !== 'showdown') return;
  await pokerNewHand(r);
}

async function pokerReset(msg = '專案重新開立，等待成員加入') {
  if (!isHost()) return;
  for (const p of state.players) await store.setPlayer(state.code, p.uid, { alive: true, pending: false });
  await store.updateRoom(state.code, {
    status: 'lobby', round: 0, order: [], stacks: {}, inHand: [], bets: {}, contrib: {}, folded: {}, allin: {}, acted: {},
    board: [], turn: null, showdown: null, result: null, handLog: [], log: logLine(msg),
  });
}

async function pokerBotAct(uid, seq) {
  const r = state.room;
  if (!isHost() || r.status !== 'betting' || r.turn !== uid || r.seq !== seq) return;
  const hd = await ensurePokerData();
  const mine = r.bets[uid] || 0, stack = r.stacks[uid] || 0;
  const d = botAction({
    hole: hd.holes[uid] || [], board: r.board || [], opponents: inHandOf(r).filter((u) => !r.folded[u] && u !== uid).length,
    pot: sumVals(r.contrib), toCall: Math.max(0, r.currentBet - mine), minRaiseTo: r.currentBet + r.minRaise,
    maxTo: mine + stack, currentBet: r.currentBet, bb: r.bb || 20,
  });
  let act = d;
  if (d.type === 'raise' && d.to >= mine + stack) act = { type: 'allin' };
  if (d.type === 'raise' && r.currentBet + r.minRaise > mine + stack) act = { type: 'call' };
  if (act.type === 'call' && r.currentBet - mine <= 0) act = { type: 'check' };
  await pokerApply(uid, { ...act, seq });
}

function pokerAutomation() {
  const r = state.room;
  state.botTimers = state.botTimers || {};
  if (r.status === 'betting') {
    const tag = `${r.gameId}-${r.seq}`;
    if (!r.turn) { // 開局後沒人能動（例如兩人都被盲注逼到全下）
      if (!state.botTimers[`p-adv-${tag}`]) state.botTimers[`p-adv-${tag}`] = setTimeout(() => guardBot(() => pokerAdvance(state.room)), 1500);
      return;
    }
    const tp = state.players.find((p) => p.uid === r.turn);
    if (tp && isBot(tp)) { scheduleBot(`p-${tag}`, () => pokerBotAct(tp.uid, r.seq)); return; }
    const a = tp && tp.action;
    if (a && a.seq === r.seq && state.pokerApplied !== tag) { state.pokerApplied = tag; return pokerApply(tp.uid, a); }
    // 超時：能過牌就過牌，否則棄牌
    const left = (r.turnSec || 60) * 1000 - (Date.now() - (r.turnStartedAt || Date.now()));
    if (!state.botTimers[`p-to-${tag}`]) {
      state.botTimers[`p-to-${tag}`] = setTimeout(() => guardBot(async () => {
        const cur = state.room;
        if (cur.seq !== r.seq || cur.turn !== r.turn) return;
        const type = (cur.bets[cur.turn] || 0) >= cur.currentBet ? 'check' : 'fold';
        await pokerApply(cur.turn, { type, seq: cur.seq });
      }), Math.max(0, left) + 500);
    }
    return;
  }
  if (r.status === 'showdown') {
    const tag = `p-next-${r.gameId}-${r.round}`;
    if (!state.botTimers[tag]) state.botTimers[tag] = setTimeout(() => guardBot(pokerNextHand), 9000);
  }
}

async function pokerSubmit(type) {
  const r = state.room;
  if (r.status !== 'betting' || r.turn !== state.uid) return;
  const a = { seq: r.seq, type };
  if (type === 'raise') {
    const to = Math.floor(Number($('#raiseTo').value));
    const mine = r.bets[state.uid] || 0, stack = r.stacks[state.uid] || 0;
    if (to >= mine + stack) a.type = 'allin';
    else if (!(to >= r.currentBet + r.minRaise)) return toast(`加注至少要到 ${r.currentBet + r.minRaise}`);
    else a.to = to;
  }
  await store.setPlayer(state.code, state.uid, { action: a });
}

function renderPoker() {
  const r = state.room, me = state.players.find((p) => p.uid === state.uid);
  const host = isHost();
  const actions = [];
  if (host && r.status === 'lobby') {
    actions.push(['pstart', '開始', state.players.length < 2]);
    actions.push(['addbot', '新增機器人', state.players.filter(isBot).length >= MAX_BOTS]);
    if (state.players.some(isBot)) actions.push(['rmbot', '移除機器人']);
  }
  if (host && r.status === 'showdown') actions.push(['pnext', '下一手']);
  if (host && r.status === 'end') actions.push(['preset', '重新開立專案']);
  actions.push(['invite', '複製邀請連結']);
  actions.push(['leave', '關閉專案']);
  const menu = `<span class="actmenu"><button class="btn sm" id="actbtn">動作 ▾</button>
    <span class="menu" id="menu" hidden>${actions.map(([id, t, dis]) => `<button data-act="${id}" ${dis ? 'disabled' : ''}>${t}</button>`).join('')}</span></span>`;
  const title = `${menu}${ICON.doc}<span class="obj-title">Supplier Quotation - PRJ-${esc(state.code)}${r.round ? ` / Q-${pad3(r.round)}` : ''}</span>
    <span class="state">${POKER_STATUS[r.status] || r.status}</span>`;
  let html = chrome(['產品', '採購管理', `PRJ-${esc(state.code)}`], title,
    [['詳細資訊', false], ['報價計劃', false], ['流程', state.tab !== 'records', 'flow'], ['記錄', state.tab === 'records', 'records'], ['供應商清單', false], ['採購設定', false]]);
  if (state.tab === 'records') { renderRecords(html); return; }
  html += '<div class="sublinks"><a href="#sec-board">公共牌</a> | <a href="#sec-members">成員</a> | <a href="#sec-hand">本手紀錄</a></div>';
  if (!me && state.playersLoaded) {
    html += `<div class="notice warn joinbar">您尚未加入此專案。
      <input id="joinName" maxlength="20" placeholder="輸入您的名字" autocomplete="off" value="${esc(loadLocal('name'))}">
      <button class="btn" id="joinBtn">加入專案</button>
      <span class="muted">${r.status === 'lobby' ? '' : '進行中，加入後列為候補，下一局參加。'}</span></div>`;
  }
  const pot = sumVals(r.contrib);
  html += botsOnlyNotice(r);
  if (r.status === 'lobby') {
    html += `<div class="notice">專案草稿中，目前 ${state.players.length} 位成員（至少 2 位）。${host ? '成員到齊後，請從「動作」選單開始。' : '請等候管理員開始。'}
      ${host ? `<br>邀請連結：<a id="invitelink">${esc(inviteUrl())}</a>　<button class="btn xs" id="copyinvite">複製</button>` : ''}</div>`;
    if (host) {
      const blinds = [[5, 10], [10, 20], [25, 50]];
      html += `<div class="notice settings">
        <label>初始籌碼：<select id="pChips">${[500, 1000, 2000].map((n) => `<option value="${n}" ${n === (r.startChips || 1000) ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label>盲注：<select id="pBlinds">${blinds.map(([a, b]) => `<option value="${a}/${b}" ${b === (r.bb || 20) ? 'selected' : ''}>${a} / ${b}</option>`).join('')}</select></label>
        <label>每次行動時限：<select id="pTime">${[30, 60, 90].map((n) => `<option value="${n}" ${n === (r.turnSec || 60) ? 'selected' : ''}>${n} 秒</option>`).join('')}</select></label>
        <span class="muted">超時自動過牌（不能過牌就棄牌）</span></div>`;
    }
  }
  if (r.status === 'betting') {
    const mine = (r.bets || {})[state.uid] || 0, stack = (r.stacks || {})[state.uid] || 0;
    const toCall = Math.max(0, r.currentBet - mine);
    const left = Math.max(0, Math.ceil(((r.turnSec || 60) * 1000 - (Date.now() - (r.turnStartedAt || Date.now()))) / 1000));
    if (r.turn === state.uid) {
      const minTo = r.currentBet + r.minRaise, maxTo = mine + stack;
      html += `<div class="notice warn bidbar"><b>輪到您行動</b>（${STREETS[r.street]}）。底池 ${pot}，${toCall ? `需跟注 ${Math.min(toCall, stack)}` : '目前不用補注'}。您的籌碼 ${stack}。<span id="countdown" class="muted">剩 ${left} 秒</span><br>
        <button class="btn" id="pFold">${ACTION_NAMES.fold}</button>
        ${toCall ? `<button class="btn" id="pCall">${ACTION_NAMES.call} ${Math.min(toCall, stack)}</button>` : `<button class="btn" id="pCheck">${ACTION_NAMES.check}</button>`}
        ${maxTo > r.currentBet && minTo <= maxTo ? `<label>${ACTION_NAMES.raise}到 <input id="raiseTo" type="number" min="${minTo}" max="${maxTo}" step="${r.bb || 20}" value="${minTo}"></label><button class="btn" id="pRaise">${ACTION_NAMES.raise}</button>` : ''}
        <button class="btn" id="pAllin">${ACTION_NAMES.allin}（${stack}）</button></div>`;
    } else {
      html += `<div class="notice">Q-${pad3(r.round)} ${STREETS[r.street]}：等待 <b>${esc(nameOf(r.turn))}</b> 行動。底池 ${pot}。<span id="countdown" class="muted">剩 ${left} 秒</span></div>`;
    }
  }
  if ((r.status === 'showdown' || r.status === 'end') && r.showdown) {
    const sd = r.showdown;
    html += `<div class="notice ok"><b>本手結果：</b>${sd.rows.filter((x) => x.won).map((x) => `${esc(x.name)} 贏得 ${x.won}`).join('、')}（底池 ${sd.pot}）
      ${r.status === 'showdown' ? '<span class="muted">（數秒後自動開始下一手）</span>' : ''}</div>`;
    if (r.status === 'end' && r.result) html += `<div class="notice ok"><b>結案：${esc(r.result.winnerName)} 贏得所有籌碼</b>（績效 +3）　<a data-tab="records">查看累計績效 ›</a></div>`;
    if (sd.opened) {
      const rows = sd.rows.map((x) => `<tr><td class="cb"><input type="checkbox" tabindex="-1"></td><td>${ICON.user}${esc(x.name)}</td><td>${x.hole.map(cardHtml).join(' ')}</td>
        <td>${esc(x.hand)}</td><td>${x.won ? `<b>+${x.won}</b>` : ''}</td></tr>`).join('');
      html += section('攤牌明細', '', sd.rows.length, `<div class="grid-wrap"><table class="grid"><thead><tr><th class="cb"><input type="checkbox" tabindex="-1"></th>
        <th>成員</th><th>手牌</th><th>牌型</th><th>贏得</th></tr></thead><tbody>${rows}</tbody></table></div>`);
    }
  }

  // 公共牌與我的手牌
  if (r.status !== 'lobby') {
    const board = r.board || [];
    // 公共牌也要按住「檢視」才顯示；已發出但遮住的顯示 ●，還沒發的顯示 —
    const slots = Array.from({ length: 5 }, (_, i) => (board[i] === undefined ? '<span class="card empty">—</span>'
      : state.revealed ? cardHtml(board[i]) : '<span class="card empty">●</span>')).join(' ');
    const hole = (state.secret && state.secret.hole) || [];
    let myRow = '';
    if (hole.length && r.status === 'betting' && inHandOf(r).includes(state.uid)) {
      const shown = state.revealed ? hole.map(cardHtml).join(' ') : '<span class="card empty">●</span> <span class="card empty">●</span>';
      const best = state.revealed && board.length >= 3 ? `　目前牌型：<b>${HAND_NAMES[evaluate([...hole, ...board])[0]]}</b>` : '';
      myRow = `<tr><td>我的手牌</td><td>${shown}${best}${(r.folded || {})[state.uid] ? '　<span class="muted">（已棄牌）</span>' : ''}</td></tr>`;
    }
    const peekBtn = board.length || myRow ? '<button class="btn xs" id="peek">按住檢視</button>' : '';
    html += `<div id="sec-board">` + section('公共牌', peekBtn, board.length, `<div class="grid-wrap"><table class="grid"><tbody>
      <tr><td style="width:7em">公共牌</td><td>${slots}</td></tr>${myRow}
      <tr><td>底池</td><td><b>${pot}</b>${r.status === 'betting' ? `　目前下注額 ${r.currentBet}` : ''}</td></tr></tbody></table></div>`) + '</div>';
  }

  // 成員
  const order = r.order && r.order.length ? r.order : state.players.map((p) => p.uid);
  const known = new Set(order);
  const list = order.map((u) => state.players.find((p) => p.uid === u) || { uid: u, name: nameOf(u) }).concat(state.players.filter((p) => !known.has(p.uid)));
  const memberRows = list.map((p) => {
    const u = p.uid, inGame = r.status !== 'lobby' && known.has(u);
    const stack = r.status === 'lobby' ? (r.startChips || 1000) : (r.stacks || {})[u] || 0;
    const tags = [u === r.dealer ? '莊' : '', u === r.sbU ? '小盲' : '', u === r.bbU ? '大盲' : ''].filter(Boolean).join('・');
    let st = '待命';
    if (r.status !== 'lobby') {
      if (!inGame) st = '候補（下一局）';
      else if (stack === 0 && !(r.allin || {})[u]) st = '已出局';
      else if (!inHandOf(r).includes(u)) st = '已出局';
      else if ((r.folded || {})[u]) st = ACTION_NAMES.fold;
      else if ((r.allin || {})[u]) st = ACTION_NAMES.allin;
      else if (r.status === 'betting' && r.turn === u) st = '行動中';
      else st = '進行中';
    }
    const rm = host && r.status === 'lobby' && u !== r.host ? `<button class="btn xs" data-remove="${esc(u)}">移除</button>` : '';
    return `<tr class="${st === '已出局' || st === ACTION_NAMES.fold ? 'off' : ''} ${r.status === 'betting' && r.turn === u ? 'turn' : ''}"><td class="cb"><input type="checkbox" tabindex="-1"></td>
      <td class="ic">${ICON.user}</td><td>${esc(p.name)}${u === r.host ? '（管理員）' : ''}${u.startsWith('bot-') ? '（系統帳號）' : ''}${tags && r.status !== 'lobby' ? `　<span class="tag">${tags}</span>` : ''}</td>
      <td>${inGame || r.status === 'lobby' ? stack : '—'}</td><td>${r.status === 'betting' ? (r.bets || {})[u] || '' : ''}</td><td>${st}</td><td class="muted">${u === state.uid ? '本人' : rm}</td></tr>`;
  }).join('');
  html += `<div id="sec-members">` + section('成員', '', list.length, `<div class="grid-wrap"><table class="grid"><thead><tr><th class="cb"><input type="checkbox" tabindex="-1"></th><th class="ic"></th>
    <th>成員</th><th>籌碼</th><th>本輪下注</th><th>狀態</th><th>備註</th></tr></thead><tbody>${memberRows}</tbody></table></div>`) + '</div>';

  if (r.status !== 'lobby') {
    const hl = (r.handLog || []).slice().reverse().map((t) => `<tr><td>${esc(t)}</td></tr>`).join('');
    html += `<div id="sec-hand">` + section(`本手紀錄 Q-${pad3(r.round)}`, '', (r.handLog || []).length, `<div class="grid-wrap"><table class="grid"><tbody>${hl || '<tr><td class="muted">尚無紀錄</td></tr>'}</tbody></table></div>`) + '</div>';
  }
  const log = (r.log || []).slice().reverse().map((l) => `<tr><td class="nowrap">${fmtTime(l.t)}</td><td>${esc(l.text)}</td></tr>`).join('');
  html += `<div id="sec-log">` + section('路由/處理記錄', '', (r.log || []).length, `<div class="grid-wrap"><table class="grid"><thead><tr><th style="width:13em">時間</th><th>內容</th></tr></thead>
    <tbody>${log || '<tr><td colspan="2" class="muted">尚無紀錄</td></tr>'}</tbody></table></div>`) + '</div>';

  const keepRaise = $('#raiseTo') ? $('#raiseTo').value : null;
  $('#main').innerHTML = html;
  bindShared();
  if (keepRaise && $('#raiseTo')) $('#raiseTo').value = keepRaise;
  const on = (id, fn) => { const el = $(id); if (el) el.onclick = () => guard(fn); };
  on('#pFold', () => pokerSubmit('fold'));
  on('#pCheck', () => pokerSubmit('check'));
  on('#pCall', () => pokerSubmit('call'));
  on('#pRaise', () => pokerSubmit('raise'));
  on('#pAllin', () => pokerSubmit('allin'));
  const sel = (id, fn) => { const el = $(id); if (el) el.onchange = () => guard(() => fn(el.value)); };
  sel('#pChips', (v) => store.updateRoom(state.code, { startChips: Number(v) }));
  sel('#pBlinds', (v) => { const [a, b] = v.split('/').map(Number); return store.updateRoom(state.code, { sb: a, bb: b }); });
  sel('#pTime', (v) => store.updateRoom(state.code, { turnSec: Number(v) }));
}

// 倒數秒數每秒更新（只改文字，不重畫整頁）
setInterval(() => {
  const el = document.getElementById('countdown');
  const r = state.room;
  if (!el || !r || r.status !== 'betting') return;
  const left = Math.max(0, Math.ceil(((r.turnSec || 60) * 1000 - (Date.now() - (r.turnStartedAt || Date.now()))) / 1000));
  el.textContent = `剩 ${left} 秒`;
}, 1000);

// ---------------- 左側導覽器（放討論區，可收合） ----------------
// 寬螢幕：討論區搬進左側面板；手機：留在頁面最下面（手機沒有導覽器）
const wideMQ = matchMedia('(min-width: 761px)');
state.navOpen = loadLocal('navOpen') !== '0'; // 預設展開
state.chatSeen = 0;
function placeChat() {
  const chat = $('#chat'), panel = $('#navchat'), content = document.querySelector('.content');
  if (wideMQ.matches) { if (chat.parentElement !== panel) panel.appendChild(chat); }
  else if (chat.parentElement !== content) content.appendChild(chat);
}
function renderNav() {
  const inProject = !!(state.code && state.room);
  const open = state.navOpen && inProject;
  $('#navpanel').hidden = !open;
  $('#navtoggle').classList.toggle('open', open);
  if (open) state.chatSeen = state.chat.length;
  const unread = inProject && !state.navOpen ? Math.max(0, state.chat.length - state.chatSeen) : 0;
  $('#navbadge').hidden = !unread;
  $('#navbadge').textContent = unread > 99 ? '99+' : String(unread);
}
$('#navtoggle').onclick = () => {
  if (!(state.code && state.room)) return toast('開啟專案後可在導覽器查看討論區');
  state.navOpen = !state.navOpen;
  saveLocal('navOpen', state.navOpen ? '1' : '0');
  renderNav();
};
wideMQ.addEventListener('change', placeChat);
document.querySelectorAll('[data-navlocked]').forEach((el) => {
  el.onclick = () => toast('您沒有此模組的存取權限，請洽系統管理員。');
});
placeChat();

// ---------------- 聊天室（討論區） ----------------
function renderChat() {
  const box = $('#chat');
  const show = !!(state.code && state.room);
  box.hidden = !show;
  if (!show) return;
  const closed = !!state.collapsed['討論區'];
  $('#chat-toggle').textContent = closed ? '⊞' : '⊟';
  $('#chat-body').hidden = closed;
  $('#chat-count').textContent = `（ 共 ${state.chat.length} 則留言 ）`;
  const list = $('#chat-list'), scroller = $('#chat-scroll');
  const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  list.innerHTML = state.chat.length ? state.chat.map((m) => {
    const d = new Date(m.t), z = (n) => String(n).padStart(2, '0');
    return `<tr class="${m.uid === state.uid ? 'mine' : ''}"><td class="nowrap muted">${z(d.getHours())}:${z(d.getMinutes())}</td>
      <td class="nowrap">${esc(m.name)}</td><td class="msg">${esc(m.text)}</td></tr>`;
  }).join('') : '<tr><td colspan="3" class="muted">尚無留言</td></tr>';
  if (nearBottom || state.chatJustSent) { scroller.scrollTop = scroller.scrollHeight; state.chatJustSent = false; }
  const input = $('#chat-input');
  input.placeholder = '輸入留言，按 Enter 發表';
  renderNav();
}

async function sendChat() {
  const input = $('#chat-input');
  const text = input.value.trim().slice(0, 200);
  const me = state.players.find((p) => p.uid === state.uid);
  const name = (me && me.name) || loadLocal('name') || '訪客';
  if (!text) return;
  input.value = '';
  state.chatJustSent = true;
  try {
    await store.sendChat(state.code, { uid: state.uid, name: name.slice(0, 20), text, t: Date.now() });
  } catch (e) {
    input.value = text;
    toast('留言失敗：' + (e.code || e.message || e));
  }
}
$('#chat-send').onclick = sendChat;
$('#chat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) sendChat(); });
$('#chat-toggle').onclick = () => { toggleSection('討論區'); renderChat(); };

const ACTS = { invite: () => copyInvite(), deal: () => hostDeal(), startvote: () => hostStartVote(), reset: () => hostReset(),
  addbot: () => hostAddBot(), rmbot: () => hostRemoveBot(), leave: async () => leave(),
  dstart: () => diceStart(), dnext: () => diceNext(), dreset: () => diceReset(),
  pstart: () => pokerStart(), pnext: () => pokerNextHand(), preset: () => pokerReset() };

// 記錄頁籤：累計績效（同一個專案連續玩的每一局）
function renderRecords(head) {
  const r = state.room;
  const rows = Object.entries(r.scores || {}).map(([uid, v]) => ({ uid, ...v }))
    .sort((a, b) => b.points - a.points || b.wins - a.wins || a.games - b.games);
  let rank = 0, prevKey = '';
  const body = rows.map((v, i) => {
    const key = `${v.points}-${v.wins}`;
    if (key !== prevKey) { rank = i + 1; prevKey = key; }
    const rate = v.games ? Math.round((v.wins / v.games) * 100) : 0;
    return `<tr class="${v.uid === state.uid ? 'turn' : ''}"><td class="cb"><input type="checkbox" tabindex="-1"></td><td>${rank}</td>
      <td>${ICON.user}${esc(v.name)}${v.uid === state.uid ? '（本人）' : ''}</td><td><b>${v.points}</b></td><td>${v.wins}</td><td>${v.games}</td><td>${rate}%</td></tr>`;
  }).join('');
  const html = head + '<div class="sublinks"><a>績效統計</a> | <a>計分說明</a></div>'
    + section('績效統計', '', rows.length, `<div class="grid-wrap"><table class="grid"><thead><tr><th class="cb"><input type="checkbox" tabindex="-1"></th>
      <th style="width:4em">排名</th><th>成員</th><th>績效分數</th><th>通過件數</th><th>參與件數</th><th>通過率</th></tr></thead>
      <tbody>${body || '<tr><td></td><td colspan="6" class="muted">尚無結案紀錄，完成一局後會出現在這裡</td></tr>'}</tbody></table></div>`)
    + section('計分說明', '', 3, `<div class="grid-wrap"><table class="grid"><tbody>
      <tr><td>標準件方（平民）審查通過</td><td>每人 +1</td></tr>
      <tr><td>異常件方（臥底＋白板）流出成功</td><td>每人 +3</td></tr>
      <tr><td>簽核時駁回到異常件負責人或規格待定成員</td><td>每次 +1</td></tr>
      </tbody></table></div>`);
  $('#main').innerHTML = html;
  bindLocked();
  bindTabs();
  document.querySelectorAll('[data-collapse]').forEach((b) => {
    b.onclick = () => { toggleSection(b.dataset.collapse); render(); };
  });
  $('#actbtn').onclick = (e) => { e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; };
  document.querySelectorAll('[data-act]').forEach((b) => {
    b.onclick = () => { $('#menu').hidden = true; guard(ACTS[b.dataset.act]); };
  });
}
function bindTabs() {
  document.querySelectorAll('#main [data-tab]').forEach((el) => {
    el.onclick = () => { state.tab = el.dataset.tab; render(); };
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
