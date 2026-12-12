import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

interface FoldableSectionProps {
  title: ReactNode;
  icon?: ReactNode;
  count?: number;
  /** One line shown under the heading while collapsed, so the closed section still says what it holds. */
  summary?: ReactNode;
  isOpen: boolean;
  onToggle: () => void;
  children?: ReactNode;
}

/**
 * Collapsible results section. The body stays mounted while collapsed (hidden with the `hidden`
 * attribute), so the content remains in the page for find-in-page and for printing, where the
 * print stylesheet reveals it (see `.foldable-body` in index.css).
 */
export function FoldableSection({ title, icon, count, summary, isOpen, onToggle, children }: FoldableSectionProps) {
  return (
    <div className="border border-slate-300 rounded-xl overflow-hidden mb-5 bg-white shadow-sm">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isOpen}
        className="analyzer-report-section-heading report-foldable-header flex w-full items-center justify-between gap-3 text-left transition-colors"
      >
        <span className="min-w-0">
          <span className="report-foldable-title flex flex-wrap items-center gap-2 font-display text-sm font-bold md:text-base">
            {icon} {title} {count !== undefined && `(${count})`}
          </span>
          {!isOpen && summary ? <span className="mt-1 block text-xs font-normal">{summary}</span> : null}
        </span>
        {isOpen ? <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0" /> : <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />}
      </button>
      <div className="foldable-body" hidden={!isOpen}>
        <div className="p-5 md:p-6 text-[15px] md:text-base leading-7 text-slate-800 space-y-4">{children}</div>
      </div>
    </div>
  );
}
