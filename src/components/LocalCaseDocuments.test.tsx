// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ALL_REPORT_FIXTURES } from '../../shared/reportFixtures';
import { listBrowserWorkspaceDocuments, type LocalWorkspaceRecord } from '../utils/caseWorkspace/localWorkspace';
import LocalCaseDocuments from './LocalCaseDocuments';

vi.mock('../utils/caseWorkspace/durableQueue', () => ({ currentQueueOwner: () => 'test-owner' }));
vi.mock('../utils/caseWorkspace/localWorkspace', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/caseWorkspace/localWorkspace')>(),
  listBrowserWorkspaceDocuments: vi.fn(),
}));

afterEach(cleanup);

// These fixtures exercise the legacy report payloads already stored in the binder.
function savedReport(fixture: typeof ALL_REPORT_FIXTURES.casAffidavit | typeof ALL_REPORT_FIXTURES.courtOrder) {
  return fixture as unknown as NonNullable<LocalWorkspaceRecord['reports']['basic']>;
}

it('switches to the selected document and keeps both report modes’ section links separate', async () => {
  const affidavit: LocalWorkspaceRecord = {
    key: 'first',
    documentId: 'first',
    owner: 'test-owner',
    caseId: 'test-case',
    filename: 'Affidavit.txt',
    mimeType: 'text/plain',
    originalContent: null,
    extractedText: '',
    savedAt: '2026-12-01T00:00:00Z',
    reports: { basic: savedReport(ALL_REPORT_FIXTURES.casAffidavit), deep: savedReport(ALL_REPORT_FIXTURES.casAffidavit) },
  };
  const order: LocalWorkspaceRecord = {
    ...affidavit,
    key: 'second',
    documentId: 'second',
    filename: 'Court order.txt',
    reports: { deep: savedReport(ALL_REPORT_FIXTURES.courtOrder) },
  };
  vi.mocked(listBrowserWorkspaceDocuments).mockResolvedValue([affidavit, order]);

  render(<LocalCaseDocuments matterId="test-case" />);
  const orderButton = await screen.findByRole('button', { name: order.filename });
  const binder = screen.getByRole('article');
  expect(binder.querySelectorAll('details[name="binder-report-mode"]')).toHaveLength(2);
  expect(binder.textContent).toContain(affidavit.filename);
  for (const mode of ['basic', 'deep']) {
    const href = '#binder-' + mode + '-report-S01';
    expect(binder.querySelector(`a[href="${href}"]`)).toBeTruthy();
    expect(binder.querySelectorAll(`[id="${href.slice(1)}"]`)).toHaveLength(1);
  }

  fireEvent.click(orderButton);
  expect(orderButton.getAttribute('aria-pressed')).toBe('true');
  const selected = within(screen.getByRole('article'));
  expect(selected.getByText(order.filename)).toBeTruthy();
  expect(selected.queryByText('Quick Review')).toBeNull();
  expect(selected.getByText(/scored for credibility or completeness/)).toBeTruthy();
});
