import React from "react";
import { Link } from "wouter";

/** Shown at the Legal Assistant route while the feature is switched off. It makes no request and offers no chat. */
export default function LegalAssistantUnavailable() {
  return (
    <section aria-labelledby="legal-unavailable-heading" className="mx-auto max-w-2xl space-y-3 p-6 text-slate-900">
      <h1 id="legal-unavailable-heading" className="text-2xl font-semibold">Legal Assistant is not available yet</h1>
      <p className="text-sm text-slate-700">
        This feature is switched off on this site. Your case workspace and document analyzer are not affected.
      </p>
      <Link href="/case-workspace" className="inline-block text-sm font-semibold text-brand-700 underline">Go to your case workspace</Link>
    </section>
  );
}
