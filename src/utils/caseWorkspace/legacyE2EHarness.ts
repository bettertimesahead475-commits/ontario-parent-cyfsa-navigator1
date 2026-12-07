import { currentQueueOwner } from './durableQueue';

/** Regression fixture only. The production bundle cannot enable legacy remote filing. */
export function legacyWorkspaceFixtureEnabled(): boolean {
  if (import.meta.env.DEV !== true || import.meta.env.VITE_E2E_LEGACY_WORKSPACE !== '1') return false;
  const owner = currentQueueOwner();
  if (owner !== 'e2e-synthetic-owner' && owner !== 'e2e-synthetic-other') return false;
  try { return localStorage.getItem('e2e_legacy_workspace_fixture') === '1'; } catch { return false; }
}
