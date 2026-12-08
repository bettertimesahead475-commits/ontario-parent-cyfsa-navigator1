// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import FoundingFamilySponsors from './FoundingFamilySponsors';
import {
  FOUNDING_SPONSOR_TIERS,
  FOUNDING_SPONSOR_EXCLUSIONS,
  FOUNDING_CURRENCY,
  formatFoundingAmount,
} from '../utils/foundingFamilyAccess';

afterEach(() => {
  cleanup();
  document.querySelectorAll('meta[name="robots"]').forEach((node) => node.remove());
  document.title = '';
});

describe('Founding Family Access terms (proposal data)', () => {
  it('proposes exactly the requested CAD tiers in ascending order', () => {
    expect(FOUNDING_CURRENCY).toBe('CAD');
    expect(FOUNDING_SPONSOR_TIERS.map((t) => t.amountCad)).toEqual([5000, 10000, 25000, 50000, 100000]);
    const ids = FOUNDING_SPONSOR_TIERS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('formats amounts with a thousands separator and the currency code', () => {
    expect(formatFoundingAmount(100000)).toBe('$100,000 CAD');
  });

  it('states the no-data-access and no-guaranteed-access rules as exclusions', () => {
    const text = FOUNDING_SPONSOR_EXCLUSIONS.join(' ');
    expect(text).toMatch(/No access to any family/);
    expect(text).toMatch(/does not guarantee that any particular family|does not guarantee that any family/);
    expect(text).toMatch(/No say in who receives access/);
  });
});

describe('FoundingFamilySponsors page', () => {
  it('shows every tier with its CAD amount and nonexclusive wording', () => {
    render(<FoundingFamilySponsors />);
    for (const tier of FOUNDING_SPONSOR_TIERS) {
      expect(screen.getByText(formatFoundingAmount(tier.amountCad))).toBeTruthy();
    }
    expect(screen.getAllByText('Nonexclusive')).toHaveLength(FOUNDING_SPONSOR_TIERS.length);
  });

  it('shows the draft status and the no-guarantee statement', () => {
    const { container } = render(<FoundingFamilySponsors />);
    expect(screen.getByRole('note').textContent).toMatch(/Draft proposal/);
    expect(container.textContent).toMatch(/does not guarantee that any particular family receives access now/);
  });

  it('shows every exclusion rule', () => {
    const { container } = render(<FoundingFamilySponsors />);
    for (const rule of FOUNDING_SPONSOR_EXCLUSIONS) {
      expect(container.textContent).toContain(rule);
    }
  });

  it('collects no data and takes no payment: no forms, inputs, buttons or checkout links', () => {
    const { container } = render(<FoundingFamilySponsors />);
    expect(container.querySelector('form')).toBeNull();
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('select')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('a[href]')).toBeNull();
  });

  it('publishes no contact address and loads no external resources', () => {
    const { container } = render(<FoundingFamilySponsors />);
    expect(container.textContent).not.toMatch(/@/);
    expect(container.innerHTML).not.toMatch(/https?:\/\//);
    expect(container.innerHTML).not.toMatch(/<script/i);
  });

  it('marks the page noindex while mounted and restores the title and robots tag on unmount', () => {
    document.title = 'Before';
    const { unmount } = render(<FoundingFamilySponsors />);
    expect(document.title).toBe('Founding Family Access Initiative (draft) | CYFSA Navigator');
    const robots = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    expect(robots?.content).toBe('noindex, nofollow');
    unmount();
    expect(document.title).toBe('Before');
    expect(document.querySelector('meta[name="robots"]')).toBeNull();
  });

  it('keeps a pre-existing robots tag and restores its prior value', () => {
    const existing = document.createElement('meta');
    existing.name = 'robots';
    existing.content = 'index, follow';
    document.head.appendChild(existing);
    const { unmount } = render(<FoundingFamilySponsors />);
    expect(existing.content).toBe('noindex, nofollow');
    unmount();
    expect(existing.content).toBe('index, follow');
    existing.remove();
  });
});
