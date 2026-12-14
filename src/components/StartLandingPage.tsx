import { Link } from "wouter";
import { FileText, Lock, MapPin, MessageSquare, Phone, Scale, Upload } from "lucide-react";

/**
 * Focused landing page for paid and social ads (/start). One headline, one free-review button, three trust points and
 * one price, so a parent arriving from an ad sees what to do next. The app shell hides the navigation rail, footer
 * export desk and floating widgets on this route (see FOCUSED_LANDING_PATHS in App.tsx).
 *
 * Claims must match the shipped product and the ad rules: educational information, not legal advice; no outcome,
 * scoring or prediction claims; the price shown is the price at checkout.
 */
export const START_PAGE_PRICE = "$19.99 CAD";

const TRUST_POINTS = [
  {
    icon: Scale,
    title: "Information, not legal advice",
    body: "CYFSA Navigator is an education tool, not a law firm. It does not predict your case. It helps you understand your papers and prepare questions for your lawyer or duty counsel.",
  },
  {
    icon: Lock,
    title: "Your documents stay yours",
    body: "Read how documents are handled in our Privacy Policy, and ask us to delete your information at any time.",
    links: [
      { href: "/privacy", label: "Privacy Policy" },
      { href: "/data-deletion", label: "Delete my data" },
    ],
  },
  {
    icon: MapPin,
    title: "Built in Ontario, by a parent",
    body: "Made for parents dealing with a children's aid society under Ontario's Child, Youth and Family Services Act.",
  },
] as const;

const STEPS = [
  { icon: Upload, title: "Upload one document", body: "An affidavit, a plan of care, a letter from CAS or a court paper." },
  { icon: FileText, title: "Read it in plain language", body: "See what it claims and what each claim is based on." },
  { icon: MessageSquare, title: "Bring better questions", body: "Take a clear list of questions to your lawyer or duty counsel." },
] as const;

export default function StartLandingPage() {
  return (
    <div className="mx-auto max-w-3xl space-y-8" id="start-landing">
      <section
        className="rounded-[2rem] border border-blue-900/40 px-6 py-10 text-white shadow-2xl shadow-blue-950/40 sm:px-10 sm:py-12"
        style={{ background: "linear-gradient(125deg, #05132f 0%, #071a44 42%, #0a245a 78%, #0d2e6e 100%)" }}
        aria-labelledby="start-title"
      >
        <p className="text-xs font-bold uppercase tracking-[0.18em] text-blue-300">For Ontario parents dealing with CAS</p>
        <h1 id="start-title" className="mt-4 font-display text-3xl font-extrabold leading-tight tracking-tight sm:text-4xl">
          Understand your CAS documents in plain language
        </h1>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-blue-100/90 sm:text-lg">
          Upload one document and see what it says, what each claim is based on, and what to ask your lawyer.
          Your first review is free.
        </p>
        <div className="mt-8">
          <Link href="/document-analyzer">
            <span
              className="inline-flex min-h-12 cursor-pointer items-center justify-center gap-2.5 rounded-xl bg-blue-600 px-7 py-4 text-base font-bold text-white shadow-lg shadow-blue-950/40 transition-all duration-200 hover:bg-blue-500 active:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              id="start-free-review-btn"
            >
              <Upload className="h-5 w-5 stroke-[2.5]" aria-hidden="true" />
              <span>Start my free review</span>
            </span>
          </Link>
          <p className="mt-3 text-sm text-blue-100/80">You sign in with Google to start. No payment is needed for your first review.</p>
        </div>
      </section>

      <section aria-labelledby="start-how-title" className="rounded-2xl border border-slate-200 bg-white p-6 sm:p-8">
        <h2 id="start-how-title" className="font-display text-xl font-bold text-slate-900">How it works</h2>
        <ol className="mt-5 grid gap-5 sm:grid-cols-3">
          {STEPS.map((step, i) => (
            <li key={step.title} className="space-y-2">
              <div className="flex items-center gap-2 text-brand-700">
                <step.icon className="h-5 w-5" aria-hidden="true" />
                <span className="text-sm font-bold">{i + 1}. {step.title}</span>
              </div>
              <p className="text-sm leading-relaxed text-slate-600">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-label="Why parents can trust this tool" className="grid gap-4 sm:grid-cols-3">
        {TRUST_POINTS.map((point) => (
          <div key={point.title} className="rounded-2xl border border-slate-200 bg-slate-50 p-5">
            <point.icon className="h-5 w-5 text-brand-600" aria-hidden="true" />
            <h3 className="mt-3 text-sm font-bold text-slate-900">{point.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-slate-600">{point.body}</p>
            {"links" in point && (
              <p className="mt-2 text-sm">
                {point.links.map((l, i) => (
                  <span key={l.href}>
                    {i > 0 && " · "}
                    <Link href={l.href} className="font-semibold text-brand-600 underline hover:text-brand-800">{l.label}</Link>
                  </span>
                ))}
              </p>
            )}
          </div>
        ))}
      </section>

      <section aria-labelledby="start-price-title" className="rounded-2xl border border-slate-200 bg-white p-6 text-center sm:p-8">
        <h2 id="start-price-title" className="font-display text-xl font-bold text-slate-900">Your first review is free</h2>
        <p className="mt-3 text-sm leading-relaxed text-slate-600">
          If you want more after that, review packs start at {START_PAGE_PRICE}, paid once by Interac e-Transfer. No subscription.
        </p>
        <div className="mt-5 flex flex-col items-center gap-3 sm:flex-row sm:justify-center">
          <Link href="/document-analyzer">
            <span className="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-xl bg-brand-600 px-6 py-3 text-sm font-bold text-white hover:bg-brand-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600">
              Start my free review
            </span>
          </Link>
          <Link href="/pricing" className="text-sm font-semibold text-brand-600 underline hover:text-brand-800">See all prices</Link>
        </div>
      </section>

      <p className="flex items-start justify-center gap-2 text-center text-sm text-slate-600">
        <Phone className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
        <span>Need a lawyer now? Legal Aid Ontario: <a href="tel:18006688258" className="font-semibold text-brand-600 underline">1-800-668-8258</a></span>
      </p>
    </div>
  );
}
