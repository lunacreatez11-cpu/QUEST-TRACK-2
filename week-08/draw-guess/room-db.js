// room-db.js  (Draw & Guess)
// The ONE place that talks to Firebase. Every value the room shares is sent
// and received only here. The page (index.html) never touches Firebase itself.
//
// What lives where in the room (apps/<id>/rooms/<CODE>/...):
//   owner, members, online, messages   -> same as the chat room
//   state/quiz      { id, drawerUid, drawerName, answerHash, len,
//                     winnerUid?, winnerName?, ended?, answer? }
//   state/scores    { <uid>: { name, score } }
//   state/typing    { <uid>: true }   while that person is typing
//   state/drawing   { <quizId>: { <strokeId>: { c, w, pts: { 0: "x,y,x,y", 1: ... } }
//                                 or { clear: true } } }
//
// Rule: the screen shows only what the server accepted.
//   - quiz and scores change only through transactions with applyLocally:false,
//     so nothing shows until the server says yes.
//   - my own drawing pieces and messages are hidden until their write succeeds.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, signInAnonymously, onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getDatabase, ref, get, set, update, push, remove, onValue, onChildAdded, onChildChanged,
  onChildRemoved, onDisconnect, serverTimestamp, query, orderByKey, limitToLast,
  runTransaction, goOffline, goOnline,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";

// Class Firebase project (public identifiers, not secrets).
const firebaseConfig = {
  apiKey: "AIzaSyBHAxOD0IbfXH7YK6uY4gI8bxf7dS3gszE",
  authDomain: "quest08-realtime-test.firebaseapp.com",
  databaseURL: "https://quest08-realtime-test-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "quest08-realtime-test",
  storageBucket: "quest08-realtime-test.firebasestorage.app",
  messagingSenderId: "318241573036",
  appId: "1:318241573036:web:ef37549ffaf0fe5adb7709",
};

// All my rooms live under apps/<my GitHub ID in lowercase>/rooms
const APP_ID = "lunacreatez11-cpu";
const ROOMS = `apps/${APP_ID}/rooms`;

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

let myUid = null;

// ---------- Sign-in (anonymous, automatic) ----------
export function startSignIn() {
  return new Promise((resolve, reject) => {
    const stop = onAuthStateChanged(auth, (user) => {
      if (user) {
        stop();
        myUid = user.uid;
        resolve(user.uid);
      }
    }, reject);
    auth.authStateReady().then(() => {
      if (!auth.currentUser) signInAnonymously(auth).catch((e) => { stop(); reject(e); });
    });
  });
}

export function getMyUid() { return myUid; }

// ---------- Room codes ----------
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function randomCode() {
  let c = "";
  for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return c;
}
export function isValidCode(code) { return /^[A-Z0-9]{4}$/.test(code); }

export async function createRoom() {
  for (let tries = 0; tries < 5; tries++) {
    const code = randomCode();
    const ownerRef = ref(db, `${ROOMS}/${code}/owner`);
    const existing = await get(ownerRef);
    if (existing.exists()) continue;
    try {
      await set(ownerRef, myUid);
      return code;
    } catch (e) {
      if (tries === 4) throw e;
    }
  }
  throw new Error("Couldn't find a free room code. Try again.");
}

// ---------- Joining / leaving ----------
let current = null;

// handlers: { onMembers, onOnline, onMessages, onQuiz, onScores, onDrawing, onConnection, onError }
export async function joinRoom(code, name, handlers) {
  await leaveRoom();
  const ownerSnap = await get(ref(db, `${ROOMS}/${code}/owner`));
  if (!ownerSnap.exists()) throw new Error(`There is no room with the code ${code}.`);

  await set(ref(db, `${ROOMS}/${code}/members/${myUid}`), { name });

  const roomPath = `${ROOMS}/${code}`;
  const connRef = push(ref(db, `${roomPath}/online/${myUid}`));
  const c = {
    code, name, roomPath, connRef, unsubs: [], handlers,
    msgs: new Map(), pendingMsgs: new Set(),
    quiz: null, drawingRaw: {}, pendingDraw: new Set(), stroke: null,
  };
  current = c;

  // Presence (one key per tab, removed by the server when the tab disconnects)
  c.unsubs.push(onValue(ref(db, ".info/connected"), async (snap) => {
    const connected = snap.val() === true;
    handlers.onConnection?.(connected);
    if (!connected || current !== c) return;
    try {
      await onDisconnect(connRef).remove();
      await set(connRef, true);
    } catch (e) { handlers.onError(e); }
  }));

  c.unsubs.push(onValue(ref(db, `${roomPath}/members`),
    (snap) => handlers.onMembers(snap.val() || {}), handlers.onError));
  c.unsubs.push(onValue(ref(db, `${roomPath}/online`),
    (snap) => handlers.onOnline(snap.val() || {}), handlers.onError));

  // Messages (my own stay hidden until the server accepts them)
  c.emitMessages = () => {
    const list = [];
    for (const [key, m] of c.msgs) if (!c.pendingMsgs.has(key)) list.push({ key, ...m });
    list.sort((a, b) => (a.at - b.at) || (a.key < b.key ? -1 : 1));
    handlers.onMessages(list);
  };
  const msgQuery = query(ref(db, `${roomPath}/messages`), orderByKey(), limitToLast(100));
  c.unsubs.push(onChildAdded(msgQuery, (s) => { c.msgs.set(s.key, s.val()); c.emitMessages(); }, handlers.onError));
  c.unsubs.push(onChildChanged(msgQuery, (s) => { c.msgs.set(s.key, s.val()); c.emitMessages(); }, handlers.onError));
  c.unsubs.push(onChildRemoved(msgQuery, (s) => { c.msgs.delete(s.key); c.emitMessages(); }, handlers.onError));

  // Quiz and scores (only changed by server-checked transactions)
  c.unsubs.push(onValue(ref(db, `${roomPath}/state/quiz`), (snap) => {
    c.quiz = snap.val();
    handlers.onQuiz(c.quiz);
    c.emitDrawing();
  }, handlers.onError));
  c.unsubs.push(onValue(ref(db, `${roomPath}/state/scores`),
    (snap) => handlers.onScores(snap.val() || {}), handlers.onError));

  // Who is typing right now (not me)
  c.unsubs.push(onValue(ref(db, `${roomPath}/state/typing`), (snap) => {
    handlers.onTyping?.(Object.keys(snap.val() || {}).filter((uid) => uid !== myUid));
  }, handlers.onError));

  // Drawing
  c.emitDrawing = () => handlers.onDrawing(confirmedStrokes(c));
  c.unsubs.push(onValue(ref(db, `${roomPath}/state/drawing`), (snap) => {
    c.drawingRaw = snap.val() || {};
    c.emitDrawing();
  }, handlers.onError));
}

export async function leaveRoom() {
  if (!current) return;
  const c = current;
  current = null;
  clearTimeout(typingTimer);
  if (typingOn) {
    typingOn = false;
    const r = ref(db, `${c.roomPath}/state/typing/${myUid}`);
    onDisconnect(r).cancel().catch(() => {});
    remove(r).catch(() => {});
  }
  stopStrokeTimer(c);
  c.unsubs.forEach((u) => u());
  try {
    await onDisconnect(c.connRef).cancel();
    await remove(c.connRef);
  } catch { /* already gone */ }
}

// ---------- Messages ----------
async function postMessage(c, text) {
  const msgRef = push(ref(db, `${c.roomPath}/messages`));
  c.pendingMsgs.add(msgRef.key);
  try {
    await set(msgRef, { uid: myUid, name: c.name, text, at: serverTimestamp() });
  } finally {
    c.pendingMsgs.delete(msgRef.key);
    c.emitMessages();
  }
}

// What the player typed in the chat. If a quiz is running and this is the
// right answer, it claims the win instead of posting the answer for all to see.
// Returns { won: true } when this guess won the round.
export async function sendChat(text) {
  if (!current) throw new Error("You are not in a room.");
  const c = current;
  const q = c.quiz;
  if (isQuizRunning(q)) {
    const guess = normalize(text);
    if (q.drawerUid === myUid) {
      const mine = loadMyAnswer(q.id);
      if (mine && guess.includes(normalize(mine))) {
        throw new Error("You're the quiz giver, so you can't say the answer.");
      }
    } else if (guess && (await hashAnswer(q.id, guess)) === q.answerHash) {
      if (await claimWin(c, q.id, text.trim())) return { won: true };
    }
  }
  await postMessage(c, text);
  return { won: false };
}

// ---------- Typing indicator ----------
// state/typing/<my uid> = true while I type; removed 3 s after my last key,
// when I send, or by the server if my connection drops.
const TYPING_IDLE_MS = 3000;
let typingOn = false;
let typingTimer = null;

function setTyping(c, on) {
  typingOn = on;
  const r = ref(db, `${c.roomPath}/state/typing/${myUid}`);
  const write = on
    ? onDisconnect(r).remove().then(() => set(r, true))
    : onDisconnect(r).cancel().then(() => remove(r));
  write.catch((e) => c.handlers.onError(e));
}

export function noteTyping() {
  const c = current;
  if (!c) return;
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => { if (current === c && typingOn) setTyping(c, false); }, TYPING_IDLE_MS);
  if (!typingOn) setTyping(c, true);
}

export function stopTyping() {
  clearTimeout(typingTimer);
  if (current && typingOn) setTyping(current, false);
}

// ---------- Quiz ----------
export function isQuizRunning(q) { return !!q && !q.winnerUid && !q.ended; }

function normalize(s) { return s.toLowerCase().replace(/\s+/g, ""); }

// Only a hash of the answer goes into the database, so others can check
// their guess without the answer being shown anywhere.
async function hashAnswer(quizId, normalizedAnswer) {
  const bytes = new TextEncoder().encode(`${quizId}:${normalizedAnswer}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The quiz giver keeps the plain answer only in this browser.
const ANSWER_KEY = (quizId) => `week08-draw-guess-answer-${quizId}`;
function loadMyAnswer(quizId) { return localStorage.getItem(ANSWER_KEY(quizId)); }
export function getMyAnswer(quizId) { return loadMyAnswer(quizId); }

// Start a quiz. Allowed when no quiz is running, or when takeOver is true
// (the page passes that only if the current quiz giver has left the room).
export async function startQuiz(answer, takeOver = false) {
  if (!current) throw new Error("You are not in a room.");
  const c = current;
  const ans = answer.trim();
  const norm = normalize(ans);
  if (norm.length < 1 || ans.length > 20) throw new Error("The answer must be 1 to 20 characters.");

  const quizId = push(ref(db, `${c.roomPath}/state/drawing`)).key; // just a fresh, unique id
  const answerHash = await hashAnswer(quizId, norm);
  localStorage.setItem(ANSWER_KEY(quizId), ans);

  const result = await runTransaction(ref(db, `${c.roomPath}/state/quiz`), (cur) => {
    if (isQuizRunning(cur) && !takeOver && cur.drawerUid !== myUid) return; // someone else is drawing
    return { id: quizId, drawerUid: myUid, drawerName: c.name, answerHash, len: [...norm].length };
  }, { applyLocally: false });
  if (!result.committed) {
    localStorage.removeItem(ANSWER_KEY(quizId));
    throw new Error("Someone else just started a quiz.");
  }

  // Tidy up drawings from older quizzes.
  const old = await get(ref(db, `${c.roomPath}/state/drawing`));
  const wipe = {};
  for (const id of Object.keys(old.val() || {})) if (id !== quizId) wipe[id] = null;
  if (Object.keys(wipe).length) await update(ref(db, `${c.roomPath}/state/drawing`), wipe);
}

// The quiz giver gives up: the round ends and the answer is shown.
export async function giveUpQuiz() {
  if (!current) throw new Error("You are not in a room.");
  const c = current;
  const quizId = c.quiz?.id;
  const answer = quizId ? loadMyAnswer(quizId) : null;
  const result = await runTransaction(ref(db, `${c.roomPath}/state/quiz`), (cur) => {
    if (!cur || cur.id !== quizId || cur.drawerUid !== myUid || !isQuizRunning(cur)) return;
    return { ...cur, ended: true, answer: answer || null };
  }, { applyLocally: false });
  if (!result.committed) throw new Error("This quiz has already ended.");
}

// The first right guess wins. The transaction makes sure only one person can.
async function claimWin(c, quizId, answerText) {
  const result = await runTransaction(ref(db, `${c.roomPath}/state/quiz`), (cur) => {
    if (!cur || cur.id !== quizId || !isQuizRunning(cur) || cur.drawerUid === myUid) return;
    return { ...cur, winnerUid: myUid, winnerName: c.name, answer: answerText };
  }, { applyLocally: false });
  if (!result.committed) return false;

  await runTransaction(ref(db, `${c.roomPath}/state/scores/${myUid}`), (cur) => ({
    name: c.name,
    score: ((cur && cur.score) || 0) + 1,
  }), { applyLocally: false });
  return true;
}

// ---------- Drawing ----------
// A stroke is sent in small pieces (every 50 ms) while the pen moves, so others
// see the line appear as it is drawn. Points are on an 800 x 600 board.
const FLUSH_MS = 50;

function strokePath(c, quizId, sid) { return `${c.roomPath}/state/drawing/${quizId}/${sid}`; }

function canIDraw(c) {
  return !!c && isQuizRunning(c.quiz) && c.quiz.drawerUid === myUid;
}

export function beginStroke(color, width, x, y) {
  const c = current;
  if (!canIDraw(c)) return;
  endStroke();
  const quizId = c.quiz.id;
  const sid = push(ref(db, `${c.roomPath}/state/drawing/${quizId}`)).key;
  c.stroke = { quizId, sid, color, width, seq: 0, buf: [Math.round(x), Math.round(y)] };
  c.stroke.timer = setInterval(() => flushStroke(c), FLUSH_MS);
}

export function addPoint(x, y) {
  const c = current;
  if (!c?.stroke) return;
  c.stroke.buf.push(Math.round(x), Math.round(y));
}

export function endStroke() {
  const c = current;
  if (!c?.stroke) return;
  flushStroke(c);
  stopStrokeTimer(c);
}

function stopStrokeTimer(c) {
  if (c.stroke) clearInterval(c.stroke.timer);
  c.stroke = null;
}

function flushStroke(c) {
  const s = c.stroke;
  if (!s || s.buf.length === 0) return;
  const piece = s.buf.join(",");
  s.buf = [];
  const seq = s.seq++;
  const key = `${s.sid}/${seq}`;
  c.pendingDraw.add(key);
  const path = strokePath(c, s.quizId, s.sid);
  const write = seq === 0
    ? set(ref(db, path), { c: s.color, w: s.width, pts: { 0: piece } })
    : set(ref(db, `${path}/pts/${seq}`), piece);
  write
    .catch((e) => c.handlers.onError(e))
    .finally(() => { c.pendingDraw.delete(key); if (current === c) c.emitDrawing(); });
}

export async function clearDrawing() {
  const c = current;
  if (!canIDraw(c)) return;
  endStroke();
  const markRef = push(ref(db, `${c.roomPath}/state/drawing/${c.quiz.id}`));
  c.pendingDraw.add(markRef.key);
  try {
    await set(markRef, { clear: true });
  } finally {
    c.pendingDraw.delete(markRef.key);
    c.emitDrawing();
  }
}

// Turn the raw drawing data into the strokes the server has accepted,
// starting after the last "clear".
function confirmedStrokes(c) {
  const quizId = c.quiz?.id;
  const all = (quizId && c.drawingRaw[quizId]) || {};
  const out = [];
  for (const sid of Object.keys(all).sort()) {
    const s = all[sid];
    if (!s) continue;
    if (s.clear) {
      if (!c.pendingDraw.has(sid)) out.length = 0;
      continue;
    }
    const pts = [];
    for (let i = 0; s.pts && s.pts[i] != null && !c.pendingDraw.has(`${sid}/${i}`); i++) {
      for (const n of String(s.pts[i]).split(",")) pts.push(Number(n));
    }
    if (pts.length >= 2) out.push({ color: s.c, width: s.w, pts });
  }
  return out;
}

// ---------- Leaving the page ----------
window.addEventListener("pagehide", () => { endStroke(); goOffline(db); });
window.addEventListener("pageshow", (e) => { if (e.persisted) goOnline(db); });
