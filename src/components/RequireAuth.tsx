/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Wraps /document-analyzer, /templates, and /signup - the three routes that touch real,
 * per-user case data. Everything else in the app (the CYFSA guide, child development info,
 * lawyer directory, the free "OPA Coach" chat, etc.) stays reachable with zero sign-in, per
 * the explicit rule that informational content is always free and never gated.
 */
import { Fragment, useEffect, useRef, useState, ReactNode } from "react";
import { onAuthStateChanged, signInWithEmailAndPassword, User } from "firebase/auth";
import { auth, signInMinimal } from "../utils/firebase";
import { Shield, Loader2 } from "lucide-react";

function signInErrorCode(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  return typeof code === "string" && /^auth\/[a-z-]{1,60}$/.test(code) ? code : "";
}

export default function RequireAuth({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null | undefined>(() => auth.currentUser ?? undefined); // undefined = still checking
  const [signingIn, setSigningIn] = useState(false);
  const signInPending = useRef(false);
  const stagingTestAuth = auth?.app?.options?.projectId === "cyfsa-navigator-e2e-20261108";
  const [testEmail, setTestEmail] = useState("");
  const [testPassword, setTestPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Safety timeout: Never stay stuck on undefined if IndexedDB or network hangs
    const timer = setTimeout(() => {
      setUser((current) => (current === undefined ? auth.currentUser : current));
    }, 2000);

    const unsubscribe = onAuthStateChanged(
      auth,
      (u) => {
        clearTimeout(timer);
        setUser(u);
      },
      (err) => {
        console.warn("[RequireAuth] Auth state unavailable", signInErrorCode(err));
        clearTimeout(timer);
        setUser(null);
      }
    );

    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setUser(auth.currentUser ?? null);
    };
    window.addEventListener("pageshow", onPageShow);

    return () => {
      clearTimeout(timer);
      window.removeEventListener("pageshow", onPageShow);
      unsubscribe();
    };
  }, []);

  const handleSignIn = async () => {
    if (signInPending.current) return;
    signInPending.current = true;
    setSigningIn(true);
    setError(null);
    try {
      const signedIn = stagingTestAuth
        ? (await signInWithEmailAndPassword(auth, testEmail, testPassword)).user
        : await signInMinimal();
      if (stagingTestAuth) setTestPassword("");
      // The click can complete before the listener updates this gate. Open the route immediately
      // only if Firebase still has that same session; never revive an account signed out elsewhere.
      if (signedIn && auth.currentUser?.uid === signedIn.uid) {
        setUser(auth.currentUser);
      } else if (!auth.currentUser) {
        setError("Google did not return an active session. Sign in again with the same account.");
      }
    } catch (e: unknown) {
      const code = signInErrorCode(e);
      if (code === "auth/popup-blocked") {
        setError("Your browser blocked the Google window. Allow pop-ups for this site, then try again.");
      } else if (code === "auth/unauthorized-domain") {
        setError("Google sign-in isn't available on this address (auth/unauthorized-domain).");
      } else if (code === "auth/popup-closed-by-user") {
        setError("The Google window closed before sign-in finished. Try again and leave the window open until it returns you here.");
      } else if (code === "auth/web-storage-unsupported") {
        setError("This browser is blocking the storage Google sign-in needs. Open the Analyzer in a regular Chrome or Edge window and try again.");
      } else if (code === "auth/network-request-failed") {
        setError("Google sign-in couldn't connect. Check your connection and try again.");
      } else {
        setError(code ? `Sign-in didn't complete (${code}). Please try again.` : "Sign-in didn't complete. Please try again.");
      }
    } finally {
      signInPending.current = false;
      setSigningIn(false);
    }
  };

  if (user === undefined) {
    return (
      <div role="status" className="flex flex-col items-center justify-center min-h-[60vh] gap-3">
        <Loader2 aria-hidden="true" className="w-6 h-6 animate-spin text-brand-500" />
        <span className="text-xs text-slate-400 font-sans">Connecting secure session...</span>
      </div>
    );
  }

  if (user === null) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 text-center font-sans">
        <div className="w-14 h-14 rounded-2xl bg-brand-50 flex items-center justify-center mb-4 border border-brand-100 shadow-xs">
          <Shield className="w-7 h-7 text-brand-600" />
        </div>
        <h2 className="font-display font-bold text-xl text-slate-900 mb-2">
          Sign in to continue
        </h2>
        <p className="text-sm text-slate-500 max-w-sm mb-6 leading-relaxed">
          Your documents, analysis, and notes are kept private to your own account - this
          keeps two different people using the same computer from ever seeing each other's
          case information.
        </p>

        {stagingTestAuth && (
          <div className="flex flex-col gap-3 w-full max-w-sm mb-4">
            <p className="text-sm text-slate-600">Isolated staging test account</p>
            <label className="text-left text-sm">Email<input type="email" autoComplete="username" value={testEmail} onChange={e => setTestEmail(e.target.value)} className="block w-full border rounded p-2" /></label>
            <label className="text-left text-sm">Password<input type="password" autoComplete="current-password" value={testPassword} onChange={e => setTestPassword(e.target.value)} className="block w-full border rounded p-2" /></label>
          </div>
        )}
        <div className="flex flex-col sm:flex-row items-center gap-3">
          <button
            onClick={handleSignIn}
            disabled={signingIn}
            className="w-full sm:w-auto px-6 py-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-sm font-semibold disabled:bg-slate-300 transition-all cursor-pointer shadow-xs"
          >
            {signingIn ? "Signing in..." : stagingTestAuth ? "Sign in to staging" : "Sign in with Google"}
          </button>
        </div>

        {error && <p role="alert" className="text-xs text-red-600 mt-4 max-w-sm bg-red-50 p-2.5 rounded-lg border border-red-200">{error}</p>}
        
        <p className="text-[11px] text-slate-600 mt-5 max-w-xs leading-normal">
          This only asks for your name and email to keep your account separate from others -
          it does not request access to your Gmail, Drive, or Photos.
        </p>
      </div>
    );
  }

  // A direct sign-in as another account must clear private component state even without an
  // intermediate signed-out render (for example, a session change in another browser tab).
  return <Fragment key={user.uid}>{children}</Fragment>;
}
