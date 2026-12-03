/**
 * DEV-SERVER-ONLY replacement for src/utils/firebase.ts, used only when E2E_MOCK_AUTH=1 under `vite serve`.
 * Same exports as the real module, backed by the synthetic identities in firebase-auth.ts.
 * Marker: E2E_STUB_AUTH_MARKER
 */
import { auth, signOut, signInAsStoredIdentity } from "./firebase-auth";

export { auth };
export const ACTIVE_ANALYZER_JOB_KEY = "OPA_ACTIVE_ANALYZER_JOB_ID";

/** The sign-in gate's button: signs in as the identity the test has chosen. Returns the current user if signed in. */
export const signInMinimal = async () => auth.currentUser ?? signInAsStoredIdentity().user;

export async function signOutOfAccount(): Promise<void> {
  try { localStorage.removeItem(ACTIVE_ANALYZER_JOB_KEY); } catch { /* storage unavailable */ }
  await auth.currentUser?.getIdToken();
  await signOut();
  window.dispatchEvent(new CustomEvent("opa-user-profile-updated"));
}
