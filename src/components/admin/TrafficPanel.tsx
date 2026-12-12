import { useEffect, useState } from 'react';
import { apiFetch } from '../../utils/api';
import { discardTrafficTab, setTrafficChoice } from '../../lib/trafficAnalytics';
import { type TrafficClass } from '../../../shared/trafficAnalytics';

type Metrics = { visits: number; views: number; ms: number };
type Dimension = Metrics & { label: string; campaign?: string };
type Breakdown = { sources: Dimension[]; pages: Dimension[]; days: Dimension[] };
type Summary = { configured: boolean; canMarkOwner?: boolean; range?: { from: string; through: string; zone: string };
  segments?: Record<TrafficClass, Metrics>; verified?: Breakdown; guests?: Breakdown };
const names: Record<TrafficClass, string> = {
  'verified-account': 'Verified signed-in visits', 'likely-visitor': 'Estimated guest visits', owner: 'Owner visits', 'product-test': 'Product tests',
  'verified-bot': 'Verified bots', 'likely-bot': 'Likely bots',
  'internal-unverified': 'Other internal', unknown: 'Unknown',
};
const trafficOrder: TrafficClass[] = ['likely-visitor', 'owner', 'product-test', 'verified-bot', 'likely-bot', 'internal-unverified', 'unknown'];
const seconds = (ms: number, n: number) => n > 0 ? (ms / n / 1000).toFixed(1) + ' s' : '—';
const nice = (s: string) => s === 'direct-unknown' ? 'Direct / no source available' : s === 'other-referral' ? 'Other referral' : s;
const views = (title: string, heading: string, rows: Dimension[], timeBy: 'visits' | 'views') => (
  <div className="overflow-x-auto">
    <h3 className="mb-1 text-sm font-semibold">{title}</h3>
    {rows.length === 0 ? <p className="text-sm text-slate-600">No visits in this group yet.</p> : (
      <table className="min-w-full text-left text-xs">
        <thead><tr>{[heading, 'Visits', 'Pageviews', 'Avg. active time'].map(c => <th key={c} scope="col" className="border-b p-2">{c}</th>)}</tr></thead>
        <tbody>{rows.map(r => <tr key={r.label + ':' + (r.campaign ?? '')} className="border-b">
          <th scope="row" className="p-2 font-medium">{nice(r.label)}{r.campaign ? <small className="block text-slate-600">{r.campaign}</small> : null}</th>
          <td className="p-2">{r.visits}</td><td className="p-2">{r.views}</td><td className="p-2">{seconds(r.ms, r[timeBy])}</td>
        </tr>)}</tbody>
      </table>
    )}
  </div>
);

export default function TrafficPanel() {
  const [days, setDays] = useState('7');
  const [group, setGroup] = useState<'verified' | 'guests'>('verified');
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [tagging, setTagging] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setSummary(null);
    setError('');
    void apiFetch('/api/admin/traffic-analytics?days=' + days, { signal: controller.signal })
      .then(async r => {
        if (!r.ok) {
          const body = await r.json().catch(() => null);
          throw new Error(r.status === 503 ? body?.error || 'Traffic data is unavailable.' : 'Could not load the private traffic report.');
        }
        const payload = await r.json();
        if (!controller.signal.aborted) setSummary(payload);
      }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [days, revision]);

  async function tag(mode: 'owner' | 'product-test' | 'clear') {
    setTagging(true);
    setMessage('');
    try {
      const res = await apiFetch('/api/admin/traffic-analytics', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
      });
      if (!res.ok) throw new Error('The browser label could not be saved.');
      discardTrafficTab();
      if (mode !== 'clear') setTrafficChoice(true);
      setMessage(mode === 'clear' ? 'The browser label was cleared.' : 'This browser is marked for 30 days or until the label is cleared.');
    } catch (e) { setMessage(e instanceof Error ? e.message : 'The browser label could not be saved.'); }
    finally { setTagging(false); }
  }

  const confirmed = summary?.segments?.['verified-account'];
  const measurements = group === 'verified' ? confirmed : summary?.segments?.['likely-visitor'];
  const breakdown = group === 'verified' ? summary?.verified : summary?.guests;
  return <section aria-label="Private traffic engagement" className="mb-4 space-y-4 rounded-xl border border-slate-200 bg-white p-4">
    <h2 className="font-semibold">Private traffic engagement</h2>
    <div className="flex flex-wrap items-center gap-3">
      <label>Period <select className="rounded border p-1" value={days} onChange={e => setDays(e.target.value)}>
        <option value="7">7 days</option><option value="30">30 days</option>
      </select></label>
      <button type="button" onClick={() => setRevision(v => v + 1)} className="rounded border px-3 py-1">Refresh</button>
    </div>
    {error ? <p role="alert">{error}</p> : !summary ? <p role="status">Loading engagement…</p> : !summary.configured
      ? <p>Traffic engagement is not enabled in this environment. The legacy campaign report is separate.</p>
      : <>
        {summary.range && <p className="text-sm text-slate-600">{summary.range.from} to {summary.range.through} ({summary.range.zone}).</p>}
        <p className="rounded border border-blue-200 bg-blue-50 p-3 text-lg"><strong>{confirmed?.visits ?? 0}</strong> Verified signed-in visits</p>
        <dl className="grid grid-cols-2 gap-2 lg:grid-cols-4">{trafficOrder.map(c => <div key={c} className="rounded border p-2">
          <dt className="text-sm">{names[c]}</dt><dd className="text-lg font-bold">{summary.segments?.[c]?.visits ?? 0}</dd>
        </div>)}</dl>
        <p className="text-sm">A verified sign-in confirms an account, not a unique human. Anonymous traffic never enters that count.</p>
        <label className="text-sm">Show details for <select className="rounded border p-1" value={group} onChange={e => setGroup(e.target.value === 'guests' ? 'guests' : 'verified')}>
          <option value="verified">Verified signed-in visits</option><option value="guests">Estimated guest visits</option>
        </select></label>
        <p className="text-sm"><strong>{measurements?.views ?? 0}</strong> pageviews · <strong>{seconds(measurements?.ms ?? 0, measurements?.visits ?? 0)}</strong> average active time per visit in this group</p>
        <div className="grid gap-4 lg:grid-cols-2">
          {views('Where these visits came from', 'Source / campaign', breakdown?.sources ?? [], 'visits')}
          {views('Which public pages they visited', 'Page', breakdown?.pages ?? [], 'views')}
          {views('Visits by day', 'Date (UTC)', breakdown?.days ?? [], 'visits')}
        </div>
        <p className="text-xs text-slate-600">Consent-based, approximate tab visits, not unique people. Active time excludes hidden pages and pauses after a minute without activity. Some readers and some automation stay unknown. Only traffic this system receives is counted; many bots never run the site. Historical campaign totals are not reclassified.</p>
        <div className="space-y-2 border-t pt-3">
          <h3 className="font-semibold">Label this browser</h3>
          <p className="text-sm text-slate-600">A label also allows opt-in public traffic measurement on this browser. Your verified owner account is separated automatically. Select Owner to cover your signed-out visits on this browser, or Product test before a test. Neither is counted as visitor traffic, even after sign-out. Clear the label when done.</p>
          <div className="flex flex-wrap gap-2">
            {summary.canMarkOwner && <button type="button" disabled={tagging} className="rounded border px-2 py-1" onClick={() => { void tag('owner'); }}>Mark as owner</button>}
            <button type="button" disabled={tagging} className="rounded border px-2 py-1" onClick={() => { void tag('product-test'); }}>Mark as product test</button>
            <button type="button" disabled={tagging} className="rounded border px-2 py-1" onClick={() => { void tag('clear'); }}>Clear browser label</button>
          </div>
          {message && <p role="status" className="text-sm">{message}</p>}
        </div>
      </>}
  </section>;
}
