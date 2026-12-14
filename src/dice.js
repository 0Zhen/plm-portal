// 吹牛骰子（畫面上是「庫存盤點」）：純邏輯，不碰畫面與資料庫。
// 點數 1～6 對應料號 P-01～P-06；1 點（P-01）預設是萬用料號。
import { randomInt } from './game.js';

export const FACES = [1, 2, 3, 4, 5, 6];
export const partName = (face) => `P-0${face}`;

export function rollDice(n) {
  return Array.from({ length: n }, () => randomInt(6) + 1).sort((a, b) => a - b);
}

// 1 點是否當萬用：開啟萬用規則，而且這一回合還沒有人申報過 P-01
export const onesWild = (wild, onesCalled) => wild && !onesCalled;

// 一組骰子裡算幾個「face」（含萬用的 1）
export function countFace(dice, face, wildActive) {
  let n = 0;
  for (const d of dice) if (d === face || (wildActive && d === 1 && face !== 1)) n++;
  return n;
}

// 申報要比上一個大：數量更多，或同數量但料號（點數）更大
export function isValidBid(prev, qty, face, totalDice) {
  if (!Number.isInteger(qty) || !Number.isInteger(face)) return false;
  if (face < 1 || face > 6 || qty < 1 || qty > totalDice) return false;
  if (!prev) return true;
  return qty > prev.qty || (qty === prev.qty && face > prev.face);
}

// 最小的合法加碼（給介面預設值與機器人用）
export function minRaise(prev, face) {
  if (!prev) return { qty: 1, face };
  return face > prev.face ? { qty: prev.qty, face } : { qty: prev.qty + 1, face };
}

// 機器人：用期望值決定要抓還是加碼。
// 自己手上確定的數量＋其他人未知骰子 × 機率（萬用時 1/3，否則 1/6）
export function botDecide({ myDice, prev, totalDice, wild, onesCalled }) {
  const unknown = totalDice - myDice.length;
  const expect = (face, onesNowCalled) => {
    const w = onesWild(wild, onesNowCalled) && face !== 1;
    return countFace(myDice, face, w) + unknown * (w ? 1 / 3 : 1 / 6);
  };
  if (prev) {
    const margin = 0.6 + Math.random() * 0.8; // 每個機器人膽量不太一樣
    if (prev.qty > expect(prev.face, onesCalled) + margin) return { type: 'challenge' };
  }
  // 選期望值最高的料號，用最小的合法加碼；偶爾虛張聲勢多喊一點
  let best = null;
  for (const face of FACES) {
    const called = onesCalled || face === 1;
    const raise = minRaise(prev, face);
    const slack = expect(face, called) - raise.qty;
    if (raise.qty <= totalDice && (!best || slack > best.slack)) best = { ...raise, slack };
  }
  if (!best || (prev && best.slack < -1.2)) return { type: 'challenge' };
  const bluff = Math.random() < 0.15 && best.qty + 1 <= totalDice ? 1 : 0;
  return { type: 'bid', qty: best.qty + bluff, face: best.face };
}

// 下一個還有骰子的人：從 fromUid 在加入順序的位置往後找（fromUid 自己出局了也適用）
export function nextTurn(order, counts, fromUid) {
  const n = order.length;
  const start = order.indexOf(fromUid);
  for (let k = 1; k <= n; k++) {
    const u = order[(start + k + n) % n];
    if ((counts[u] || 0) > 0) return u;
  }
  return null;
}
