import React, { useEffect, useState } from 'react';
import { ReportSections } from './ReportSections';
import { normalizeAnalysisReport } from '../utils/analysisReport';
import { currentQueueOwner } from '../utils/caseWorkspace/durableQueue';
import { listBrowserWorkspaceDocuments, LOCAL_WORKSPACE_EVENT, readLocalSelectedCase, type LocalWorkspaceRecord } from '../utils/caseWorkspace/localWorkspace';

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadOriginal(row: LocalWorkspaceRecord): void {
  if (!row.originalContent || currentQueueOwner() !== row.owner) return;
  const content = row.mimeType === 'text/plain' ? row.originalContent : Uint8Array.from(atob(row.originalContent), c => c.charCodeAt(0));
  download(new Blob([content], { type: 'application/octet-stream' }), row.filename);
}

/** The document library and report viewer only read from the signed-in person's current browser. */
export default function LocalCaseDocuments({ matterId, compact = false }: { matterId?: string | null; compact?: boolean }) {
  const owner = currentQueueOwner();
  const caseId = matterId === undefined ? (owner ? readLocalSelectedCase(owner) : null) : matterId;
  const [loaded, setLoaded] = useState<{ owner: string; caseId: string | null; records: LocalWorkspaceRecord[] } | null>(null);
  const [notice, setNotice] = useState('');
  const [search, setSearch] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const records = loaded?.owner === owner && loaded.caseId === caseId ? loaded.records : [];
  const searchTerm = search.trim().toLowerCase();
  const visibleRecords = searchTerm ? records.filter(row => row.filename.toLowerCase().includes(searchTerm)) : records;
  const selectedRecord = visibleRecords.find(row => row.key === selectedKey) ?? visibleRecords[0];
  const unfiledCount = records.filter(row => row.caseId === null).length;
  useEffect(() => {
    setSearch('');
    setSelectedKey(null);
    setNotice('');
    if (!owner) return;
    let generation = 0;
    const refresh = () => {
      if (compact) return;
      const request = ++generation;
      void listBrowserWorkspaceDocuments(owner, caseId).then(result => {
        if (request === generation && currentQueueOwner() === owner) setLoaded({ owner, caseId, records: result });
      }).catch(() => {
        if (request === generation && currentQueueOwner() === owner) setNotice('This browser could not open its saved files.');
      });
    };
    refresh();
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ owner: string; error?: string }>).detail;
      if (detail?.owner !== owner) return;
      if (detail.error) setNotice(detail.error);
      refresh();
    };
    window.addEventListener(LOCAL_WORKSPACE_EVENT, onChange);
    window.addEventListener('storage', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      generation++;
      window.removeEventListener(LOCAL_WORKSPACE_EVENT, onChange);
      window.removeEventListener('storage', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [owner, caseId, compact]);

  return (
    <section aria-label="Files saved in this browser" className="mb-4 rounded-xl border border-slate-200 bg-white p-4 text-sm space-y-3">
      <h2 className="font-bold">{compact ? "Files saved in this browser" : "Parent Case Binder"}</h2>
      <p className="text-slate-700">Analyzer uploads and finished reports are filed here automatically on this device. This library does not sync to Google Drive or another device. Download copies before clearing browser data.</p>
      <p className="text-xs text-slate-600">Running an analysis still sends the document for processing. Saving or reopening it here does not run another analysis.</p>
      {!compact && records.length > 0 && (
        <div className="space-y-2">
          <p className="text-slate-700">{records.length} {records.length === 1 ? 'file' : 'files'} · Oldest upload first{unfiledCount > 0 ? ` · ${unfiledCount} uploaded without a case selected` : ''}</p>
          <label className="block">
            <span className="block font-semibold mb-1">Find a file in this binder</span>
            <input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search by filename" className="w-full max-w-sm rounded border border-slate-300 p-2" />
          </label>
        </div>
      )}
      {notice && <p role="status" className="text-red-800">{notice}</p>}
      {compact
        ? <a className="font-semibold underline" href="/case-workspace">Open Case Workspace</a>
        : records.length === 0
          ? <p>No files saved in this browser for this case yet. <a className="font-semibold underline" href="/document-analyzer">Go to Document Analyzer</a>.</p>
          : visibleRecords.length === 0
            ? <p role="status">No files match that filename.</p>
            : selectedRecord && (
              <>
                <nav aria-label="Saved documents" className="flex flex-wrap gap-2">
                  {visibleRecords.map(row => (
                    <button
                      key={row.key}
                      type="button"
                      aria-pressed={row.key === selectedRecord.key}
                      className="max-w-full break-all rounded border border-slate-300 px-3 py-2 aria-pressed:bg-slate-900 aria-pressed:text-white"
                      onClick={() => setSelectedKey(row.key)}
                    >
                      {row.filename}
                    </button>
                  ))}
                </nav>
                <SavedDocument row={selectedRecord} onError={setNotice} />
              </>
            )}
    </section>
  );
}

function SavedDocument({ row, onError }: { row: LocalWorkspaceRecord; onError: (message: string) => void }) {
  return (
    <article key={row.key} className="rounded-lg border border-slate-200 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <p className="font-semibold break-all">{row.filename}</p>
        {row.caseId === null && <span className="text-xs text-slate-600">No case selected at upload</span>}
        <time className="text-xs text-slate-600" dateTime={row.uploadedAt || row.savedAt}>{row.uploadedAt ? 'Uploaded ' : 'Saved '}{new Date(row.uploadedAt || row.savedAt).toLocaleDateString()}</time>
        {row.originalContent && <button type="button" className="font-semibold underline" onClick={() => {
          try { downloadOriginal(row); } catch { onError('The original could not be downloaded.'); }
        }}>Download original</button>}
      </div>
      {(['basic', 'deep'] as const).map(mode => {
        const report = normalizeAnalysisReport(row.reports[mode] ?? null);
        if (!report) return null;
        return <details key={mode} name="binder-report-mode" className="rounded border border-slate-200 p-3">
          <summary className="cursor-pointer font-semibold">{mode === 'basic' ? 'Quick Review' : 'Forensic Deep Scan'}</summary>
          <div className="mt-3">
            <button type="button" className="font-semibold underline mb-2" onClick={() => {
              if (currentQueueOwner() === row.owner) download(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), `${row.filename}.${mode}.json`);
            }}>Download report data</button>
            <ReportSections report={report} audience="parent" anchorPrefix={`binder-${mode}-report`} />
          </div>
        </details>;
      })}
    </article>
  );
}
