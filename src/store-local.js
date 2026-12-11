// 本機示範模式：用 localStorage 當資料庫，同一台電腦的多個分頁會即時同步。
// 跟 store-firebase.js 是同一組介面，方便沒設定 Firebase 時先測流程。
const P = 'plm-demo:';
const listeners = new Set();

function read(path) {
  try { return JSON.parse(localStorage.getItem(P + path)); } catch { return null; }
}
function write(path, val) {
  localStorage.setItem(P + path, JSON.stringify(val));
  for (const l of listeners) l(path); // 同一分頁自己也要收到
}
addEventListener('storage', (e) => {
  if (e.key && e.key.startsWith(P)) for (const l of listeners) l(e.key.slice(P.length));
});
function listen(match, fire) {
  const l = (path) => { if (match(path)) fire(); };
  listeners.add(l);
  fire();
  return () => listeners.delete(l);
}

export const mode = 'local';

export async function init() {
  let uid = sessionStorage.getItem('plm-demo-uid');
  if (!uid) { uid = 'u' + Math.random().toString(36).slice(2, 10); sessionStorage.setItem('plm-demo-uid', uid); }
  return uid;
}

export async function getRoom(code) { return read(`rooms/${code}`); }
export async function createRoom(code, data) { write(`rooms/${code}`, data); }
export async function updateRoom(code, patch) { write(`rooms/${code}`, { ...read(`rooms/${code}`), ...patch }); }
export function watchRoom(code, cb) { return listen((p) => p === `rooms/${code}`, () => cb(read(`rooms/${code}`))); }

export async function setPlayer(code, uid, data) {
  write(`rooms/${code}/players/${uid}`, { ...read(`rooms/${code}/players/${uid}`), ...data });
}
export async function deletePlayer(code, uid) {
  localStorage.removeItem(P + `rooms/${code}/players/${uid}`);
  for (const l of listeners) l(`rooms/${code}/players/${uid}`);
}
export async function getPlayer(code, uid) { return read(`rooms/${code}/players/${uid}`); }
export function watchPlayers(code, cb) {
  const pre = `rooms/${code}/players/`;
  return listen((p) => p.startsWith(pre), () => {
    const out = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k.startsWith(P + pre)) out.push({ uid: k.slice((P + pre).length), ...read(k.slice(P.length)) });
    }
    cb(out);
  });
}

export async function setSecret(code, uid, data) { write(`rooms/${code}/secrets/${uid}`, data); }
export function watchSecret(code, uid, cb) {
  const path = `rooms/${code}/secrets/${uid}`;
  return listen((p) => p === path, () => cb(read(path)));
}
export async function setHostData(code, data) { write(`rooms/${code}/host/state`, data); }
export async function getHostData(code) { return read(`rooms/${code}/host/state`); }

// 聊天室：每則訊息一個 key，依時間排序
export async function sendChat(code, msg) {
  write(`rooms/${code}/chat/${msg.t}-${Math.random().toString(36).slice(2, 6)}`, msg);
}
export function watchChat(code, cb) {
  const pre = `rooms/${code}/chat/`;
  return listen((p) => p.startsWith(pre), () => {
    const out = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k.startsWith(P + pre)) out.push(read(k.slice(P.length)));
    }
    cb(out.sort((a, b) => a.t - b.t).slice(-100));
  });
}
