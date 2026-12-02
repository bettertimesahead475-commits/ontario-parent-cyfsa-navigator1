/**
 * DEV-SERVER-ONLY replacement for src/utils/firebase.ts, used only when E2E_MOCK_AUTH=1 under `vite serve`.
 * Same exports as the real module, backed by the synthetic owner from firebase-auth.ts.
 * Marker: E2E_STUB_AUTH_MARKER
 */
import { auth } from "./firebase-auth";

export { auth };
export const ACTIVE_ANALYZER_JOB_KEY = "OPA_ACTIVE_ANALYZER_JOB_ID";

export const signInMinimal = async () => auth.currentUser;

export async function signOutOfAccount(): Promise<void> {
  try { localStorage.removeItem(ACTIVE_ANALYZER_JOB_KEY); } catch { /* storage unavailable */ }
  await auth.currentUser?.getIdToken();
  auth.currentUser = null;
  window.dispatchEvent(new CustomEvent("opa-user-profile-updated"));
}
