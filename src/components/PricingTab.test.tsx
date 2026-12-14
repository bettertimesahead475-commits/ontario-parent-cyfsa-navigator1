// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import PricingTab, { INTAKE_EMAIL, PAYMENT_EMAIL } from './PricingTab';
import { CONTACT_EMAIL, DEFAULT_PAYMENT_EMAIL, resolvePaymentEmail } from '../../functions/api/_payment-email';

// Mock wouter
const mockSetLocation = vi.fn();
vi.mock('wouter', () => ({
  useLocation: () => ['/pricing', mockSetLocation],
  Link: ({ children, href }: any) => <a href={href}>{children}</a>,
}));

// Mock Firebase
vi.mock('../utils/firebase', () => ({
  auth: { currentUser: null },
  signInMinimal: vi.fn(async () => ({ email: 'testparent@example.com' })),
}));

describe('PricingTab Branding & Payment Instructions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            prices: {
              Basic: 19.99,
              Premium: 49.99,
              Pro: 149,
              Community5: 2000,
              Community10: 3500,
              Community25: 7500,
            },
          }),
      })
    ) as any;
  });

  afterEach(() => {
    cleanup();
  });

  it('sends e-Transfers to the donations Gmail inbox and keeps intake on chris@cyfsanavigator.com', () => {
    render(<PricingTab currentTier="Basic" onChangeTier={vi.fn()} />);

    // Organizational intake stays on the business address
    const intakeLinks = screen.getAllByRole('link', { name: /chris@cyfsanavigator\.com/i });
    expect(intakeLinks.length).toBeGreaterThan(0);
    expect(intakeLinks[0].getAttribute('href')).toBe('mailto:chris@cyfsanavigator.com');

    // Activator card names the e-Transfer inbox, not the business address
    const activator = screen.getByText(/If you already sent an Interac e-Transfer to/i);
    expect(activator.textContent).toContain('donations.ontarioparentassist@gmail.com');
    expect(activator.textContent).not.toContain('chris@cyfsanavigator.com');
  });

  it('uses the same addresses as the server', () => {
    expect(PAYMENT_EMAIL).toBe(DEFAULT_PAYMENT_EMAIL);
    expect(INTAKE_EMAIL).toBe(CONTACT_EMAIL);
    expect(resolvePaymentEmail(undefined)).toBe('donations.ontarioparentassist@gmail.com');
    expect(resolvePaymentEmail('  Pay@Example.test ')).toBe('pay@example.test');
  });

  it('renders all four primary plans with accurate prices, quotas, and billing types', () => {
    render(<PricingTab currentTier="Basic" onChangeTier={vi.fn()} />);

    // Free / Self-Represented
    expect(screen.getAllByText(/Free \/ Self-Represented/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/1 Free Quick Document Review \+ 1 Free Forensic Deep Scan/i).length).toBe(2);
    expect(screen.queryByText(/3 Free Quick/i)).toBeNull();
    expect(screen.getByText('1 Quick + 1 Forensic (once)', { selector: 'td.text-slate-800' })).toBeDefined();
    expect(screen.getByText(/No card needed • One-time free analyses/i)).toBeDefined();

    // Analyzer Basic
    expect(screen.getAllByText(/Analyzer Basic/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/3 Quick Document Reviews included/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/One-Time Payment • No Subscription/i).length).toBe(2);

    // Analyzer Premium
    expect(screen.getAllByText(/Analyzer Premium/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/5 Forensic Dual-Pass or Quick Analyses/i).length).toBeGreaterThan(0);

    // Individual Case Access
    expect(screen.getAllByText(/Individual Case Access/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/5 Forensic Analyses per monthly billing cycle/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/Monthly Access • Standard Entitlement Rules/i)).toBeDefined();
  });

  it('lists Final Case Assessment as planned only for Individual Case Access', () => {
    render(<PricingTab currentTier="Basic" onChangeTier={vi.fn()} />);

    const row = screen.getByRole('row', { name: /Final Case Assessment/i });
    expect(Array.from(row.querySelectorAll('td'), cell => cell.textContent)).toEqual([
      '—', '—', '—', 'Planned',
    ]);
  });

  it('renders community and organizational sponsorship tiers with verified limits', () => {
    render(<PricingTab currentTier="Basic" onChangeTier={vi.fn()} />);

    expect(screen.getAllByText(/Community.*Legal Clinic Sponsorship/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Community 5/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/5 sponsored families/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Community 10/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/10 sponsored families/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Community 25/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/25 sponsored families/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Regional \/ Enterprise/i).length).toBeGreaterThan(0);
  });

  it('explains what happens when document analysis allocation is exhausted', () => {
    render(<PricingTab currentTier="Basic" onChangeTier={vi.fn()} />);

    expect(screen.getAllByText(/How Analysis Allocations Work/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/2\. Your work is never locked/i)).toBeDefined();
    expect(screen.getByText(/3\. Adding more analyses/i)).toBeDefined();
  });

  it('opens checkout modal when clicking Get Access', async () => {
    render(<PricingTab currentTier="Basic" onChangeTier={vi.fn()} userEmail="parent@example.com" firebaseSignedIn />);

    const getAccessBtn = screen.getByRole('button', { name: /Get Access \(\$19\.99\)/i });
    fireEvent.click(getAccessBtn);

    // Modal appears
    expect(screen.getByRole('dialog')).toBeDefined();
    expect(screen.getByText(/Interac e-Transfer Checkout/i)).toBeDefined();
    expect(screen.getByText(/Create Payment Instructions/i)).toBeDefined();
  });

  it('requires Firebase sign-in before payment instructions, even when a profile email is stored', () => {
    render(<PricingTab currentTier="Basic" onChangeTier={vi.fn()} userEmail="parent@example.com" firebaseSignedIn={false} />);

    fireEvent.click(screen.getByRole('button', { name: /Get Access \(\$19\.99\)/i }));

    expect(screen.getAllByText(/Sign in with Google/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Create Payment Instructions/i)).toBeNull();
  });

  it('describes the automatic payment check and activation under Your orders, with no emailed-code promise', () => {
    render(<PricingTab currentTier="Basic" onChangeTier={vi.fn()} />);

    // The payment-check Worker approves the order and the customer activates it in their account; no code is emailed.
    expect(screen.getAllByText(/Your transfer is checked automatically/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/under Your orders/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/access code is delivered directly to your email/i)).toBeNull();
    expect(screen.queryByText(/Enter the code here to activate/i)).toBeNull();
  });

  describe('e-Transfer destination comes from the server (env.PAYMENT_EMAIL via request-access payTo)', () => {
    const checkout = async (requestAccessBody: Record<string, unknown>) => {
      const writeText = vi.fn(() => Promise.resolve());
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      global.fetch = vi.fn((url: string) =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve(String(url).includes('/api/request-access') ? requestAccessBody : { prices: {} }),
        })
      ) as any;
      render(<PricingTab currentTier="Basic" onChangeTier={vi.fn()} userEmail="parent@example.com" firebaseSignedIn />);
      fireEvent.click(screen.getByRole('button', { name: /Get Access \(\$19\.99\)/i }));
      fireEvent.click(screen.getByRole('button', { name: /Create Payment Instructions/i }));
      await waitFor(() => expect(screen.getByText(/Send Interac e-Transfer To/i)).toBeDefined());
      const dialog = screen.getByRole('dialog');
      fireEvent.click(screen.getByTitle('Copy email'));
      return { dialog, writeText };
    };

    it('shows and copies the payTo returned by the server, not the built-in address', async () => {
      const { dialog, writeText } = await checkout({ referenceNumber: 'PS-TEST-0001', amount: 19.99, payTo: 'payments@example.test' });
      expect(dialog.textContent).toContain('payments@example.test');
      expect(dialog.textContent).not.toContain('donations.ontarioparentassist@gmail.com');
      expect(writeText).toHaveBeenCalledWith('payments@example.test');
    });

    it('falls back to the built-in address only when payTo is absent or blank', async () => {
      const { dialog, writeText } = await checkout({ referenceNumber: 'PS-TEST-0002', amount: 19.99 });
      expect(dialog.textContent).toContain('donations.ontarioparentassist@gmail.com');
      expect(writeText).toHaveBeenCalledWith('donations.ontarioparentassist@gmail.com');
      cleanup();
      const blank = await checkout({ referenceNumber: 'PS-TEST-0003', amount: 19.99, payTo: '  ' });
      expect(blank.writeText).toHaveBeenCalledWith('donations.ontarioparentassist@gmail.com');
    });
  });
});
