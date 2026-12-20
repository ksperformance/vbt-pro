// Cloud sync through Firebase (Google sign-in + Firestore). The phone/computer copy in localStorage stays the
// source the app reads from, so everything works offline; this module only merges it with the cloud copy.
// Data lives under users/{uid}/athletes|workouts|deleted, one small document per item.
import { loadAthletes, loadHistory, loadDeleted, mergeRemote, onDataChange } from './history.js';

const SDK = 'https://www.gstatic.com/firebasejs/11.0.2/';
const CONFIG = {
  apiKey: 'AIzaSyDFSPvyP3tDAZIOZkRQrPSOI3uhdSJqVXo',
  authDomain: 'vbt-pro.firebaseapp.com',
  projectId: 'vbt-pro',
  storageBucket: 'vbt-pro.firebasestorage.app',
  messagingSenderId: '573022725684',
  appId: '1:573022725684:web:234ae7b8f4d27159078c61',
};

/** status: 'loading' | 'unavailable' | 'signedout' | 'syncing' | 'ok' | 'error' */
export const state = { status: 'loading', user: null, lastSync: null, error: null };
const listeners = new Set();
export const onSyncState = (fn) => listeners.add(fn);
const set = (patch) => {
  Object.assign(state, patch);
  listeners.forEach((fn) => fn(state));
};

let fb = null; // loaded SDK modules
let auth = null;
let db = null;
let unsubscribe = [];
const remote = { athletes: new Map(), workouts: new Map(), deleted: new Map() };
let ready = new Set();
let timer = null;

const plain = (o) => JSON.parse(JSON.stringify(o)); // Firestore rejects undefined

export async function initSync() {
  try {
    const [app, authMod, fs] = await Promise.all([
      import(`${SDK}firebase-app.js`), import(`${SDK}firebase-auth.js`), import(`${SDK}firebase-firestore.js`),
    ]);
    fb = { ...app, ...authMod, ...fs };
    const application = fb.initializeApp(CONFIG);
    auth = fb.getAuth(application);
    db = fb.getFirestore(application);
  } catch {
    // offline on first load: local-only until the next start
    set({ status: 'unavailable' });
    return;
  }
  fb.onAuthStateChanged(auth, (user) => {
    stop();
    if (user) start(user);
    else set({ status: 'signedout', user: null });
  });
  onDataChange(() => schedule());
}

export async function signIn() {
  try {
    await fb.signInWithPopup(auth, new fb.GoogleAuthProvider());
  } catch (err) {
    if (err.code !== 'auth/popup-closed-by-user' && err.code !== 'auth/cancelled-popup-request') {
      set({ status: 'error', error: err.code === 'auth/unauthorized-domain' ? 'Domena nie jest dodana w Firebase (Authentication → Settings → Authorized domains).' : err.message });
    }
  }
}

export const signOutUser = () => fb.signOut(auth);
export const syncNow = () => reconcile();

function stop() {
  unsubscribe.forEach((u) => u());
  unsubscribe = [];
  ready = new Set();
  for (const m of Object.values(remote)) m.clear();
}

function start(user) {
  set({ status: 'syncing', user: { name: user.displayName, email: user.email }, error: null });
  for (const kind of Object.keys(remote)) {
    unsubscribe.push(fb.onSnapshot(
      fb.collection(db, 'users', user.uid, kind),
      (snap) => {
        remote[kind].clear();
        snap.docs.forEach((d) => remote[kind].set(d.data().id ?? d.id, d.data()));
        ready.add(kind);
        schedule();
      },
      (err) => set({ status: 'error', error: err.code === 'permission-denied' ? 'Brak uprawnień: ustaw reguły Firestore.' : err.message }),
    ));
  }
}

const schedule = () => {
  clearTimeout(timer);
  timer = setTimeout(reconcile, 400);
};

async function reconcile() {
  if (!auth?.currentUser || ready.size < 3) return;
  const uid = auth.currentUser.uid;
  try {
    // 1. cloud -> this device
    const changed = mergeRemote({
      athletes: [...remote.athletes.values()], workouts: [...remote.workouts.values()], deleted: [...remote.deleted.values()],
    });
    // 2. this device -> cloud: whatever is newer here, and deletions the cloud has not seen
    const writes = [];
    const put = (kind, id, data) => writes.push(fb.setDoc(fb.doc(db, 'users', uid, kind, id), plain(data)));
    for (const a of loadAthletes()) if ((a.updatedAt ?? 0) > (remote.athletes.get(a.id)?.updatedAt ?? -1)) put('athletes', a.id, a);
    for (const w of loadHistory()) if ((w.updatedAt ?? 0) > (remote.workouts.get(w.id)?.updatedAt ?? -1)) put('workouts', w.id, w);
    for (const d of loadDeleted()) {
      const key = `${d.kind}-${d.id}`;
      if (!remote.deleted.has(d.id) && !remote.deleted.has(key)) put('deleted', key, { ...d, key });
      const coll = d.kind === 'athlete' ? 'athletes' : 'workouts';
      if (remote[coll].has(d.id)) writes.push(fb.deleteDoc(fb.doc(db, 'users', uid, coll, d.id)));
    }
    await Promise.all(writes);
    set({ status: 'ok', lastSync: new Date(), error: null });
    if (changed) window.dispatchEvent(new Event('vbt-data-changed'));
  } catch (err) {
    set({ status: 'error', error: err.message });
  }
}
