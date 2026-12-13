/**
 * DEV-SERVER-ONLY stand-in for the 'firebase/auth' module. Wired by vite.config.ts only when E2E_MOCK_AUTH=1 and the
 * command is `serve`, so no production build can contain it. It signs in synthetic users with no network call.
 * The identity is chosen by the test through localStorage (`e2e_identity`); sign-out is remembered in
 * `e2e_signed_out` so a reload stays signed out until the test signs in again. Tokens are `e2e:<uid>`, which the
 * E2E backend accepts in place of a Firebase ID token.
 * Marker: E2E_STUB_AUTH_MARKER
 */
export const E2E_SYNTHETIC_UID = "e2e-synthetic-owner";
export const E2E_SYNTHETIC_EMAIL = "owner.e2e@example.test";

export interface User {
  uid: string;
  email: string | null;
  getIdToken(): Promise<string>;
}

const IDENTITY_KEY = "e2e_identity";
const SIGNED_OUT_KEY = "e2e_signed_out";

function storedIdentity(): { uid: string; email: string } {
  try {
    const raw = localStorage.getItem(IDENTITY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.uid === "string" && typeof parsed?.email === "string") return parsed;
    }
  } catch { /* storage unavailable: fall back to the default owner */ }
  return { uid: E2E_SYNTHETIC_UID, email: E2E_SYNTHETIC_EMAIL };
}

function userFor(identity: { uid: string; email: string }): User {
  return { uid: identity.uid, email: identity.email, getIdToken: async () => `e2e:${identity.uid}` };
}

function initialUser(): User | null {
  try {
    if (localStorage.getItem(SIGNED_OUT_KEY) === "1") return null;
  } catch { /* storage unavailable */ }
  return userFor(storedIdentity());
}

export const auth = { currentUser: initialUser() as User | null, app: { options: { projectId: "e2e-synthetic" } } };

export function getAuth(): typeof auth { return auth; }

type AuthListener = (user: User | null) => void;
const listeners = new Set<AuthListener>();

/** Like Firebase: a new listener is told the current state, and every listener hears each later change. */
function notify() {
  for (const next of [...listeners]) next(auth.currentUser);
}

export function onAuthStateChanged(_auth: unknown, next: AuthListener): () => void {
  listeners.add(next);
  const handle = setTimeout(() => next(auth.currentUser), 0);
  return () => { clearTimeout(handle); listeners.delete(next); };
}

export class GoogleAuthProvider {}

export function signInAsStoredIdentity(): { user: User } {
  try { localStorage.removeItem(SIGNED_OUT_KEY); } catch { /* storage unavailable */ }
  auth.currentUser = userFor(storedIdentity());
  notify();
  return { user: auth.currentUser };
}

export async function signInWithPopup() { return signInAsStoredIdentity(); }
export async function signInWithEmailAndPassword() { return signInAsStoredIdentity(); }
export async function signOut() {
  try { localStorage.setItem(SIGNED_OUT_KEY, "1"); } catch { /* storage unavailable */ }
  auth.currentUser = null;
  notify();
}

// Mirror Firebase Auth's cross-tab session broadcast when another tab signs out or switches accounts.
if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key !== SIGNED_OUT_KEY && event.key !== IDENTITY_KEY && event.key !== null) return;
    const next = initialUser();
    if (auth.currentUser?.uid === next?.uid && auth.currentUser?.email === next?.email) return;
    auth.currentUser = next;
    notify();
  });
}
