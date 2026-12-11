// Firebase 模式：Firestore＋匿名登入。資料結構：
//   rooms/{code}                    房間狀態（所有人可讀，只有主持人可改）
//   rooms/{code}/players/{uid}      玩家（所有人可讀；本人可改名字與投票，主持人可改存活）
//   rooms/{code}/secrets/{uid}      這個玩家的詞（只有本人與主持人可讀）
//   rooms/{code}/host/state         身分與兩個詞（只有主持人可讀）
//   rooms/{code}/chat/{id}          聊天室訊息（所有人可讀，成員可新增，不能改或刪）
// 權限細節見 firestore.rules。
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, signInAnonymously } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc, onSnapshot, collection, addDoc, query, orderBy, limitToLast,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

export const mode = 'firebase';

export async function init() {
  // 先等瀏覽器裡保存的登入狀態讀回來；直接呼叫 signInAnonymously 會在還原完成前建立新身分，
  // 重新整理後就變成另一個人（不再是專案成員、主持人也失去權限）。
  await auth.authStateReady();
  if (auth.currentUser) return auth.currentUser.uid;
  const cred = await signInAnonymously(auth);
  return cred.user.uid;
}

const roomRef = (code) => doc(db, 'rooms', code);

export async function getRoom(code) {
  const s = await getDoc(roomRef(code));
  return s.exists() ? s.data() : null;
}
export async function createRoom(code, data) { await setDoc(roomRef(code), data); }
export async function updateRoom(code, patch) { await updateDoc(roomRef(code), patch); }
export function watchRoom(code, cb) {
  return onSnapshot(roomRef(code), (s) => cb(s.exists() ? s.data() : null), (err) => cb(null, err));
}

export async function setPlayer(code, uid, data) {
  await setDoc(doc(db, 'rooms', code, 'players', uid), data, { merge: true });
}
export async function deletePlayer(code, uid) { await deleteDoc(doc(db, 'rooms', code, 'players', uid)); }
export async function getPlayer(code, uid) {
  const s = await getDoc(doc(db, 'rooms', code, 'players', uid));
  return s.exists() ? s.data() : null;
}
export function watchPlayers(code, cb) {
  return onSnapshot(collection(db, 'rooms', code, 'players'),
    (qs) => cb(qs.docs.map((d) => ({ uid: d.id, ...d.data() }))),
    (err) => console.error('players', err));
}

export async function setSecret(code, uid, data) { await setDoc(doc(db, 'rooms', code, 'secrets', uid), data); }
export function watchSecret(code, uid, cb) {
  return onSnapshot(doc(db, 'rooms', code, 'secrets', uid),
    (s) => cb(s.exists() ? s.data() : null),
    () => cb(null)); // 還沒發詞時沒有權限或文件不存在，都當作 null
}
export async function setHostData(code, data) { await setDoc(doc(db, 'rooms', code, 'host', 'state'), data); }
export async function getHostData(code) {
  const s = await getDoc(doc(db, 'rooms', code, 'host', 'state'));
  return s.exists() ? s.data() : null;
}

export async function sendChat(code, msg) { await addDoc(collection(db, 'rooms', code, 'chat'), msg); }
export function watchChat(code, cb) {
  const q = query(collection(db, 'rooms', code, 'chat'), orderBy('t'), limitToLast(100));
  return onSnapshot(q, (qs) => cb(qs.docs.map((d) => d.data())), (err) => console.error('chat', err));
}
