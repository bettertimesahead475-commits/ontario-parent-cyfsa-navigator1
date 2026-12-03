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
        className="w-full p-5 bg-slate-50 flex items-center justify-between hover:bg-slate-100 transition-colors text-left"
      >
        <h5 className="font-display font-bold text-gray-900 text-sm md:text-base tracking-wide flex items-center gap-2 text-slate-800">
          {icon} {title} {count !== undefined && `(${count})`}
        </h5>
        {!isOpen && summary ? <span className="mt-1 block text-xs text-slate-600">{summary}</span> : null}
        {isOpen ? <ChevronDown className="w-4 h-4 text-slate-500" /> : <ChevronRight className="w-4 h-4 text-slate-500" />}
      </button>
      <div className="foldable-body" hidden={!isOpen}>
        <div className="p-5 md:p-6 text-[15px] md:text-base leading-7 text-slate-800 space-y-4">{children}</div>
      </div>
    </div>
  );
}
