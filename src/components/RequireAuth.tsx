/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Wraps /document-analyzer, /templates, and /signup - the three routes that touch real,
 * per-user case data. Everything else in the app (the CYFSA guide, child development info,
 * lawyer directory, the free "OPA Coach" chat, etc.) stays reachable with zero sign-in, per
 * the explicit rule that informational content is always free and never gated.
 */
import { Fragment, useEffect, useState, ReactNode } from "react";
import { onAuthStateChanged, signInWithEmailAndPassword, User } from "firebase/auth";
import { auth, signInMinimal } from "../utils/firebase";
import { Shield, Loader2 } from "lucide-react";

export default function RequireAuth({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null | undefined>(undefined); // undefined = still checking
  const [signingIn, setSigningIn] = useState(false);
  const stagingTestAuth = auth?.app?.options?.projectId === "cyfsa-navigator-e2e-20261108";
  const [testEmail, setTestEmail] = useState("");
  const [testPassword, setTestPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Safety timeout: Never stay stuck on undefined if IndexedDB or network hangs
    const timer = setTimeout(() => {
      setUser((current) => (current === undefined ? null : current));
    }, 2000);

    const unsubscribe = onAuthStateChanged(
      auth,
      (u) => {
        clearTimeout(timer);
        setUser(u);
      },
      (err) => {
        console.warn("[RequireAuth] Auth state subscription warning:", err);
        clearTimeout(timer);
        setUser(null);
      }
    );

    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  const handleSignIn = async () => {
    setSigningIn(true);
    setError(null);
    try {
      if (stagingTestAuth) {
        await signInWithEmailAndPassword(auth, testEmail, testPassword);
        setTestPassword("");
      } else {
        await signInMinimal();
      }
      // onAuthStateChanged above will pick up the new user automatically.
    } catch (e: any) {
      const code = e?.code || "";
      if (code === "auth/popup-blocked") {
        setError("Google popup was blocked by your browser. Please allow popups and try again.");
      } else if (code === "auth/unauthorized-domain") {
        setError("This domain is not yet authorized in Firebase Console (auth/unauthorized-domain).");
      } else if (code === "auth/popup-closed-by-user") {
        setError("Google sign-in popup was closed before completion.");
      } else {
        setError("Sign-in did not complete. Please try again.");
      }
    } finally {
      setSigningIn(false);
    }
  };

  if (user === undefined) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] gap-3">
        <Loader2 className="w-6 h-6 animate-spin text-brand-500" />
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

        {error && <p className="text-xs text-red-600 mt-4 max-w-sm bg-red-50 p-2.5 rounded-lg border border-red-200">{error}</p>}
        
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
