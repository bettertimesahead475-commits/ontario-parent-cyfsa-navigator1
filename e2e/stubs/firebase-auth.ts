/**
 * DEV-SERVER-ONLY stand-in for the 'firebase/auth' module. Wired by vite.config.ts only when E2E_MOCK_AUTH=1 and the
 * command is `serve`, so no production build can contain it. It signs in one synthetic owner with no network call.
 * Marker: E2E_STUB_AUTH_MARKER
 */
export const E2E_SYNTHETIC_UID = "e2e-synthetic-owner";
export const E2E_SYNTHETIC_EMAIL = "owner.e2e@example.test";

export interface User {
  uid: string;
  email: string | null;
  getIdToken(): Promise<string>;
}

const currentUser: User = {
  uid: E2E_SYNTHETIC_UID,
  email: E2E_SYNTHETIC_EMAIL,
  getIdToken: async () => "e2e-synthetic-token",
};

export const auth = { currentUser: currentUser as User | null, app: { options: { projectId: "e2e-synthetic" } } };

export function getAuth(): typeof auth { return auth; }

export function onAuthStateChanged(_auth: unknown, next: (user: User | null) => void): () => void {
  const handle = setTimeout(() => next(currentUser), 0);
  return () => clearTimeout(handle);
}

export class GoogleAuthProvider {}
export async function signInWithPopup() { return { user: currentUser }; }
export async function signInWithEmailAndPassword() { return { user: currentUser }; }
export async function signOut() { auth.currentUser = null; }
