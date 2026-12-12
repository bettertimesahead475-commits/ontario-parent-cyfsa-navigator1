import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { captureFirstTouch, hasAnalyticsConsent, isInternalAnalyticsExcluded, trackEvent, hasAnalyticsDecision, isAnalyticsBuildEnabled, setAnalyticsConsent } from "../lib/analytics";
import { normalizeAnalyticsPath } from "../../shared/campaignAnalytics";

/**
 * Consent prompt for campaign measurement. Rendered only when the analytics build flag is on
 * and the visitor has not yet decided. Wording is a DRAFT pending Chris's approval (see docs/CAMPAIGN_ANALYTICS.md).
 */
export default function AnalyticsConsentBanner() {
  const [visible, setVisible] = useState(() => isAnalyticsBuildEnabled() && !hasAnalyticsDecision());
  // Stay mounted after the choice so client-side navigation is measured too.
  const [path] = useLocation();
  const lastPage = useRef<string | null>(null);
  useEffect(() => {
    const page = normalizeAnalyticsPath(path);
    if (page === "other" || window.location.hostname !== "cyfsanavigator.com" ||
        !isAnalyticsBuildEnabled() || isInternalAnalyticsExcluded() || !hasAnalyticsConsent()) {
      lastPage.current = null;
      return;
    }
    if (lastPage.current === page) return;
    lastPage.current = page;
    captureFirstTouch();
    trackEvent("page_view", { pathname: page });
  }, [path, visible]);

  if (!visible) return null;

  const choose = (granted: boolean) => {
    setAnalyticsConsent(granted);
    setVisible(false);
  };

  return (
    <div role="region" aria-label="Measurement choice" className="fixed inset-x-0 bottom-0 z-50 border-t border-slate-200 bg-white p-4 shadow-lg">
      <div className="mx-auto flex max-w-5xl flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm leading-relaxed text-slate-700">
          We would like to count visits from our social media campaigns, and whether people sign up or use the free analyzer. We record only the campaign name and page area, never anything you type or upload, and no cookies. You can decline and still use the site in full. See our <Link href="/privacy" className="font-semibold text-brand-600 underline">Privacy Policy</Link>.
        </p>
        <div className="flex shrink-0 gap-2">
          <button type="button" onClick={() => choose(false)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50">Decline</button>
          <button type="button" onClick={() => choose(true)} className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-800">Accept</button>
        </div>
      </div>
    </div>
  );
}
