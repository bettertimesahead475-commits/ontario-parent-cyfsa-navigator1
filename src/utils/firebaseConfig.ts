import type { FirebaseOptions } from 'firebase/app';

/**
 * Test authentication is accepted only by the isolated staging origin.
 * `hostname` is '' only outside a browser (the build-time prerender): there is no origin to check and no sign-in can
 * happen, so a validated isolated configuration is used rather than failing the build or falling back to production.
 */
export function selectFirebaseConfig(defaultConfig: FirebaseOptions, stagingJson: string | undefined, hostname: string): FirebaseOptions {
  if (!stagingJson) return defaultConfig;
  const candidate = JSON.parse(stagingJson) as FirebaseOptions;
  if (candidate.projectId !== 'cyfsa-navigator-e2e-20261108' || !candidate.apiKey || !candidate.appId || candidate.authDomain !== 'cyfsa-navigator-e2e-20261108.firebaseapp.com') {
    throw new Error('Invalid isolated Firebase test configuration.');
  }
  if (hostname === '') return candidate;
  if (hostname !== 'cyfsa-navigator-staging.pages.dev' && !hostname.endsWith('.cyfsa-navigator-staging.pages.dev')) {
    throw new Error('Staging Firebase configuration requires the isolated staging origin.');
  }
  return candidate;
}
