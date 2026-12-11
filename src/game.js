// 誰是臥底：純邏輯（不碰畫面、不碰資料庫）
import { WORD_PAIRS } from './words.js';

export function randomInt(n) {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % n;
}

export function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 房號：4 碼，去掉容易看錯的 0/O/1/I
export function newRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 4; i++) s += chars[randomInt(chars.length)];
  return s;
}

export function defaultUndercoverCount(n) {
  return n >= 9 ? 3 : n >= 6 ? 2 : 1;
}

export const MIN_PLAYERS = 3;

// 發詞：回傳 { civilian, undercover, roles: { uid: 'civilian' | 'undercover' | 'blank' } }
// 白板（blank）拿不到詞，跟臥底同一陣營；6 人以上才允許。壞人總數一定少於平民。
export const BLANK_MIN_PLAYERS = 6;
export function deal(uids, undercoverCount, pairs = WORD_PAIRS, blankCount = 0) {
  if (uids.length < MIN_PLAYERS) throw new Error(`至少要 ${MIN_PLAYERS} 人`);
  const maxBad = Math.floor((uids.length - 1) / 2);
  const b = uids.length >= BLANK_MIN_PLAYERS ? Math.max(0, Math.min(blankCount, maxBad - 1)) : 0;
  const k = Math.max(1, Math.min(undercoverCount, maxBad - b));
  const pair = pairs[randomInt(pairs.length)];
  const flip = randomInt(2) === 1; // 哪個詞給臥底也隨機
  const civilian = flip ? pair[1] : pair[0];
  const undercover = flip ? pair[0] : pair[1];
  const order = shuffle(uids);
  const roles = {};
  order.forEach((uid, i) => { roles[uid] = i < k ? 'undercover' : i < k + b ? 'blank' : 'civilian'; });
  return { civilian, undercover, roles };
}

// 計票：votes = { voterUid: targetUid }；只算活著的人投給活著的人
// 回傳 { out: uid | null, counts: { uid: n }, tie: [uid...] }
export function tally(votes, aliveUids) {
  const alive = new Set(aliveUids);
  const counts = {};
  for (const [voter, target] of Object.entries(votes)) {
    if (!alive.has(voter) || !alive.has(target)) continue;
    counts[target] = (counts[target] || 0) + 1;
  }
  let max = 0;
  for (const c of Object.values(counts)) max = Math.max(max, c);
  const top = Object.keys(counts).filter((u) => counts[u] === max);
  if (max === 0) return { out: null, counts, tie: [] };
  if (top.length > 1) return { out: null, counts, tie: top };
  return { out: top[0], counts, tie: [] };
}

// 勝負：臥底與白板全出局 → 平民勝；臥底＋白板人數 ≥ 平民人數 → 臥底方勝
export function winner(roles, aliveUids) {
  let u = 0, c = 0;
  for (const uid of aliveUids) roles[uid] === 'civilian' ? c++ : u++;
  if (u === 0) return 'civilian';
  if (u >= c) return 'undercover';
  return null;
}
