// 德州撲克（無限注）純邏輯：牌、牌型判斷、邊池、機器人。不碰畫面與資料庫。
// 牌用 0～51 的整數：點數 rank = floor(c/4)+2（2～14，14 = A），花色 suit = c % 4。
import { shuffle } from './game.js';

// ---- 顯示用文字集中在這裡；之後要換成偽裝版（例如料號）只改這一段 ----
export const SUITS = ['♠', '♥', '♦', '♣'];
export const RANKS = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
export const HAND_NAMES = ['高牌', '一對', '兩對', '三條', '順子', '同花', '葫蘆', '四條', '同花順'];
export const ACTION_NAMES = { fold: '棄牌', check: '過牌', call: '跟注', raise: '加注', allin: '全下', blind: '盲注' };
export const rankOf = (c) => Math.floor(c / 4) + 2;
export const suitOf = (c) => c % 4;
export const cardText = (c) => `${RANKS[rankOf(c)] || rankOf(c)}${SUITS[suitOf(c)]}`;
export const isRedSuit = (c) => suitOf(c) === 1 || suitOf(c) === 2;

export const newDeck = () => shuffle(Array.from({ length: 52 }, (_, i) => i));

// ---- 牌型判斷：7 張（或 5、6 張）挑最好的 5 張 ----
// 回傳 [牌型 0～8, ...比大小用的點數]，陣列逐項比較，越大越好
function straightHigh(rankSet) {
  for (let hi = 14; hi >= 5; hi--) {
    let ok = true;
    for (let k = 0; k < 5; k++) {
      const r = hi - k === 1 ? 14 : hi - k; // A 可以當 1 用在 A-2-3-4-5
      if (!rankSet.has(r)) { ok = false; break; }
    }
    if (ok) return hi;
  }
  return 0;
}

export function evaluate(cards) {
  const bySuit = [[], [], [], []];
  const count = new Map();
  for (const c of cards) {
    bySuit[suitOf(c)].push(rankOf(c));
    count.set(rankOf(c), (count.get(rankOf(c)) || 0) + 1);
  }
  const flush = bySuit.find((s) => s.length >= 5);
  if (flush) {
    const sf = straightHigh(new Set(flush));
    if (sf) return [8, sf];
  }
  // 依（張數, 點數）由大到小排
  const groups = [...count.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const ranksDesc = [...count.keys()].sort((a, b) => b - a);
  const kickers = (exclude, n) => ranksDesc.filter((r) => !exclude.includes(r)).slice(0, n);
  if (groups[0][1] === 4) return [7, groups[0][0], ...kickers([groups[0][0]], 1)];
  if (groups[0][1] === 3 && groups.length > 1 && groups[1][1] >= 2) return [6, groups[0][0], groups[1][0]];
  if (flush) return [5, ...flush.slice().sort((a, b) => b - a).slice(0, 5)];
  const st = straightHigh(new Set(count.keys()));
  if (st) return [4, st];
  if (groups[0][1] === 3) return [3, groups[0][0], ...kickers([groups[0][0]], 2)];
  if (groups[0][1] === 2 && groups.length > 1 && groups[1][1] === 2) {
    const [p1, p2] = [groups[0][0], groups[1][0]];
    return [2, p1, p2, ...kickers([p1, p2], 1)];
  }
  if (groups[0][1] === 2) return [1, groups[0][0], ...kickers([groups[0][0]], 3)];
  return [0, ...ranksDesc.slice(0, 5)];
}

export function compareHands(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d;
  }
  return 0;
}

// ---- 邊池：依每個人這手總投入（contrib）切層 ----
// 回傳 [{ amount, eligible: [uid] }]；棄牌的人出的錢算進底池，但不能贏
export function buildPots(contrib, folded) {
  const rem = { ...contrib };
  const pots = [];
  for (;;) {
    const live = Object.keys(rem).filter((u) => rem[u] > 0 && !folded[u]);
    if (!live.length) break;
    const level = Math.min(...live.map((u) => rem[u]));
    let amount = 0;
    for (const u of Object.keys(rem)) {
      const take = Math.min(rem[u], level);
      amount += take;
      rem[u] -= take;
    }
    pots.push({ amount, eligible: live });
  }
  // 只剩棄牌者多出來的錢（例如有人加注後棄牌）併進最後一個池
  const leftover = Object.values(rem).reduce((a, b) => a + b, 0);
  if (leftover && pots.length) pots[pots.length - 1].amount += leftover;
  return pots;
}

// ---- 機器人：蒙地卡羅估勝率，再跟底池賠率比較 ----
export function estimateEquity(hole, board, opponents, iters = 250) {
  if (opponents < 1) return 1;
  const known = new Set([...hole, ...board]);
  const rest = Array.from({ length: 52 }, (_, i) => i).filter((c) => !known.has(c));
  let win = 0;
  for (let t = 0; t < iters; t++) {
    // 部分洗牌：只需要對手的牌＋剩下的公共牌
    const need = opponents * 2 + (5 - board.length);
    for (let i = 0; i < need; i++) {
      const j = i + Math.floor(Math.random() * (rest.length - i));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    const fullBoard = board.concat(rest.slice(opponents * 2, need));
    const mine = evaluate(hole.concat(fullBoard));
    let best = 1; // 1 = 贏，0.5 = 平手，0 = 輸
    for (let o = 0; o < opponents && best > 0; o++) {
      const d = compareHands(mine, evaluate([rest[o * 2], rest[o * 2 + 1], ...fullBoard]));
      if (d < 0) best = 0;
      else if (d === 0) best = Math.min(best, 0.5);
    }
    win += best;
  }
  return win / iters;
}

// toCall：還要補多少才能跟；minRaiseTo：最少要加注到多少；maxTo：全下時的總額
export function botAction({ hole, board, opponents, pot, toCall, minRaiseTo, maxTo, currentBet, bb }) {
  const eq = estimateEquity(hole, board, opponents);
  const odds = toCall > 0 ? toCall / (pot + toCall) : 0;
  const r = Math.random();
  const raiseTo = (frac) => Math.min(maxTo, Math.max(minRaiseTo, Math.round((currentBet + pot * frac) / bb) * bb));
  const strong = 1 / (opponents + 1) + 0.25; // 人越多，要越強才算好牌
  if (toCall === 0) {
    if (eq > strong || r < 0.08) return { type: 'raise', to: raiseTo(0.6) };
    return { type: 'check' };
  }
  if (eq > strong + 0.1 && r < 0.6 && minRaiseTo <= maxTo) return { type: 'raise', to: raiseTo(0.75) };
  if (eq > odds + 0.05 || (toCall <= bb && eq > 0.25)) return { type: 'call' };
  if (r < 0.05) return { type: 'call' }; // 偶爾不講理地跟一下
  return { type: 'fold' };
}
