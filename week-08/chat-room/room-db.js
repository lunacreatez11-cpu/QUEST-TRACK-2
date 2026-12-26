// room-db.js
// The ONE place that talks to Firebase. Every value the room shares
// (owner, members, online, messages) is sent and received only here.
// The page (index.html) calls these functions and never touches Firebase itself.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, signInAnonymously, onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getDatabase, ref, get, set, push, remove, onValue, onChildAdded, onChildChanged,
  onChildRemoved, onDisconnect, serverTimestamp, query, orderByKey, limitToLast,
  goOffline, goOnline,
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
// Auth state is saved in this browser, so coming back gives the same uid.
export function startSignIn() {
  return new Promise((resolve, reject) => {
    const stop = onAuthStateChanged(auth, (user) => {
      if (user) {
        stop();
        myUid = user.uid;
        resolve(user.uid);
      }
    }, reject);
    // Only sign in if this browser has no saved user yet.
    auth.authStateReady().then(() => {
      if (!auth.currentUser) signInAnonymously(auth).catch((e) => { stop(); reject(e); });
    });
  });
}

export function getMyUid() { return myUid; }

// ---------- Room codes ----------
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I to avoid mix-ups
function randomCode() {
  let c = "";
  for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return c;
}
export function isValidCode(code) { return /^[A-Z0-9]{4}$/.test(code); }

// Create a room: claim rooms/<code>/owner. The rules reject it if the code is taken,
// so we try a few codes. Resolves only after the server accepted the write.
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
      if (tries === 4) throw e; // someone grabbed it at the same moment, or a real error
    }
  }
  throw new Error("Couldn't find a free room code. Try again.");
}

// ---------- Joining / leaving ----------
let current = null; // { code, name, connRef, unsubs: [] }

// Join: check the room exists, save my nickname in members, then start listening.
// handlers: { onMembers(map), onOnline(map), onMessages(list), onError(err) }
export async function joinRoom(code, name, handlers) {
  await leaveRoom();
  const ownerSnap = await get(ref(db, `${ROOMS}/${code}/owner`));
  if (!ownerSnap.exists()) throw new Error(`There is no room with the code ${code}.`);

  await set(ref(db, `${ROOMS}/${code}/members/${myUid}`), { name });

  const roomPath = `${ROOMS}/${code}`;
  const connRef = push(ref(db, `${roomPath}/online/${myUid}`)); // one key per tab
  current = { code, name, connRef, unsubs: [], handlers };

  // Presence: every time we (re)connect, register "remove me when I disconnect"
  // and then mark this tab as online. Closing the tab drops the connection.
  current.unsubs.push(onValue(ref(db, ".info/connected"), async (snap) => {
    const connected = snap.val() === true;
    handlers.onConnection?.(connected);
    if (!connected || current?.connRef !== connRef) return;
    try {
      await onDisconnect(connRef).remove();
      await set(connRef, true);
    } catch (e) { handlers.onError(e); }
  }));

  current.unsubs.push(onValue(ref(db, `${roomPath}/members`),
    (snap) => handlers.onMembers(snap.val() || {}), handlers.onError));

  current.unsubs.push(onValue(ref(db, `${roomPath}/online`),
    (snap) => handlers.onOnline(snap.val() || {}), handlers.onError));

  // Messages: show only what the server accepted.
  // My own new message appears locally before the server answers, so it is
  // kept hidden (pending) until the write succeeds.
  const msgs = new Map();
  const pending = new Set();
  current.msgs = msgs;
  current.pending = pending;
  current.emitMessages = () => {
    const list = [];
    for (const [key, m] of msgs) if (!pending.has(key)) list.push({ key, ...m });
    list.sort((a, b) => (a.at - b.at) || (a.key < b.key ? -1 : 1));
    handlers.onMessages(list);
  };
  const msgQuery = query(ref(db, `${roomPath}/messages`), orderByKey(), limitToLast(100));
  current.unsubs.push(onChildAdded(msgQuery, (s) => { msgs.set(s.key, s.val()); current?.emitMessages(); }, handlers.onError));
  current.unsubs.push(onChildChanged(msgQuery, (s) => { msgs.set(s.key, s.val()); current?.emitMessages(); }, handlers.onError));
  current.unsubs.push(onChildRemoved(msgQuery, (s) => { msgs.delete(s.key); current?.emitMessages(); }, handlers.onError));
}

export async function leaveRoom() {
  if (!current) return;
  const c = current;
  current = null;
  c.unsubs.forEach((u) => u());
  try {
    await onDisconnect(c.connRef).cancel();
    await remove(c.connRef);
  } catch { /* already gone */ }
}

// ---------- Sending ----------
// The time is the server's time (serverTimestamp), not this computer's clock.
export async function sendMessage(text) {
  if (!current) throw new Error("You are not in a room.");
  const c = current;
  const msgRef = push(ref(db, `${ROOMS}/${c.code}/messages`));
  c.pending.add(msgRef.key);
  try {
    await set(msgRef, { uid: myUid, name: c.name, text, at: serverTimestamp() });
  } finally {
    c.pending.delete(msgRef.key);
    c.emitMessages();
  }
}

// ---------- Leaving the page ----------
// Going back / to another address: close the connection right away so the
// server removes this tab from "online". Coming back (back/forward cache): reconnect.
window.addEventListener("pagehide", () => goOffline(db));
window.addEventListener("pageshow", (e) => { if (e.persisted) goOnline(db); });
