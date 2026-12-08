import { useEffect } from 'react';
import {
  FOUNDING_SPONSOR_TIERS,
  FOUNDING_SPONSOR_BENEFITS,
  FOUNDING_SPONSOR_EXCLUSIONS,
  FOUNDING_STATUS_NOTICE,
  FOUNDING_DISCLAIMERS,
  formatFoundingAmount,
} from '../utils/foundingFamilyAccess';

// Draft sponsorship page. It collects no data, takes no payment and links to nothing.
// It asks search engines not to index it while it is mounted.
export default function FoundingFamilySponsors() {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Founding Family Access Initiative (draft) | CYFSA Navigator';

    let robots = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    const createdRobots = robots === null;
    if (!robots) {
      robots = document.createElement('meta');
      robots.name = 'robots';
      document.head.appendChild(robots);
    }
    const previousRobots = robots.content;
    robots.content = 'noindex, nofollow';

    return () => {
      document.title = previousTitle;
      if (robots) {
        if (createdRobots) robots.remove();
        else robots.content = previousRobots;
      }
    };
  }, []);

  return (
    <main className="max-w-5xl mx-auto px-4 sm:px-6 py-10 space-y-10 text-left">
      <header className="space-y-4">
        <div className="flex items-center gap-3">
          <img src="/logo.webp" alt="CYFSA Navigator logo" width="48" height="48" className="w-12 h-12 rounded-xl object-cover" />
          <span className="px-3 py-1 bg-amber-50 text-amber-900 rounded-full font-sans font-semibold tracking-wider text-[10px] uppercase border border-amber-200">
            Draft proposal
          </span>
        </div>
        <h1 className="font-display font-extrabold text-3xl sm:text-4xl text-slate-900">
          Founding Family Access Initiative
        </h1>
        <p className="text-slate-700 text-base leading-relaxed max-w-3xl">
          Corporate sponsors could help fund access to CYFSA Navigator for Ontario parents who cannot afford it.
          Sponsorship is nonexclusive. It does not guarantee that any particular family receives access now.
        </p>
        <p role="note" className="text-sm text-slate-700 bg-slate-100 border border-slate-200 rounded-xl p-4">
          {FOUNDING_STATUS_NOTICE}
        </p>
      </header>

      <section aria-labelledby="tiers-heading" className="space-y-4">
        <h2 id="tiers-heading" className="font-display font-extrabold text-2xl text-slate-900">
          Proposed sponsorship tiers (CAD)
        </h2>
        <p className="text-sm text-slate-600">
          Every tier is nonexclusive and receives the same benefits. Amounts and cadence are proposals for owner review.
        </p>
        <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
          {FOUNDING_SPONSOR_TIERS.map((tier) => (
            <li key={tier.id} className="bg-white p-5 rounded-2xl border border-slate-200 space-y-2 shadow-sm">
              <span className="text-[10px] font-sans font-bold uppercase text-brand-700 tracking-wider block">{tier.label}</span>
              <p className="font-display font-black text-2xl text-slate-900">{formatFoundingAmount(tier.amountCad)}</p>
              <p className="text-xs text-slate-600">Nonexclusive</p>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="benefits-heading" className="bg-white border border-slate-200 rounded-2xl p-6 space-y-3">
        <h2 id="benefits-heading" className="font-display font-extrabold text-xl text-slate-900">What sponsors receive</h2>
        <ul className="list-disc pl-5 space-y-2 text-sm text-slate-700">
          {FOUNDING_SPONSOR_BENEFITS.map((benefit) => (
            <li key={benefit}>{benefit}</li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="exclusions-heading" className="bg-slate-50 border border-slate-200 rounded-2xl p-6 space-y-3">
        <h2 id="exclusions-heading" className="font-display font-extrabold text-xl text-slate-900">What sponsors never receive</h2>
        <ul className="list-disc pl-5 space-y-2 text-sm text-slate-700">
          {FOUNDING_SPONSOR_EXCLUSIONS.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="contact-heading" className="space-y-2">
        <h2 id="contact-heading" className="font-display font-extrabold text-xl text-slate-900">Contact</h2>
        <p className="text-sm text-slate-700">Contact details will be published before any sponsorship is offered.</p>
      </section>

      <footer className="border-t border-slate-200 pt-6 space-y-2">
        {FOUNDING_DISCLAIMERS.map((line) => (
          <p key={line} className="text-xs text-slate-600 leading-relaxed">{line}</p>
        ))}
      </footer>
    </main>
  );
}
