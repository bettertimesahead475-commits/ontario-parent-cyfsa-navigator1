#!/usr/bin/env node
// FairFile case review + case chat: QA preview upload, run by Chris from his own signed-in computer.
//
//   node scripts/qa/fairfile-casecore-qa.mjs check   read-only: verify the QA project and its preview settings
//   node scripts/qa/fairfile-casecore-qa.mjs up      check, build, add walkthrough settings to the QA preview, upload
//   node scripts/qa/fairfile-casecore-qa.mjs test    (optional) run the browser walkthrough from this computer
//   node scripts/qa/fairfile-casecore-qa.mjs down    delete the preview upload and put the preview settings back
//
// It uses your own `wrangler login`, never an API token: it refuses to run if CLOUDFLARE_API_TOKEN or
// CLOUDFLARE_API_KEY is set. It only ever names the QA project (cyfsa-navigator-staging) and the preview branch
// fairfile-casecore, never the live project, and stops before any change if a setting points anywhere but QA.
// No model key is added; answers are scripted (QA_SCRIPTED_MODEL), so no paid calls are possible.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ACCOUNT = '6dea4d69ac820b3b1736b302971190df';
const QA_PROJECT = 'cyfsa-navigator-staging';
const LIVE_PROJECT = 'cyfsa-navigator-git-staging';
const BRANCH = 'fairfile-casecore';
const QA_ORIGIN = 'https://cyfsa-navigator-staging.pages.dev';
const QA_BASE_URL = `https://${BRANCH}.${QA_PROJECT}.pages.dev`;
const QA_FIREBASE = 'cyfsa-navigator-e2e-20261108';
const QA_SUPABASE_URL = 'https://ebdnxzcvcyogjaiqydkt.supabase.co';
const QA_LEGAL_KB_DB = '56544c9b-196e-4d7c-9243-35a7b1cb6a48';
const QA_PRODUCTION_BRANCH = 'migration/cloudflare-staging-20261029';
const STATE_FILE = '.qa-fairfile-casecore.state.json'; // original preview settings (no secret values), for `down`
const MODEL_KEY = /ANTHROPIC|GEMINI|OPENAI|_API_KEY$/;
const WALKTHROUGH_VARS = {
  ANALYZER_ENABLED: 'true', QA_SCRIPTED_MODEL: 'true', APP_ENVIRONMENT: 'qa', CASECORE_CASE_REVIEW: 'true',
  CASE_ASSESSMENT_BROWSER_ENABLED: 'true', CASE_ASSESSMENT_BROWSER_RETENTION_CONFIRMED: 'true',
  STAGING_SUPABASE_URL: QA_SUPABASE_URL,
};
const WALKTHROUGH_SECRET = 'STAGING_SUPABASE_SERVICE_ROLE_KEY';

let changed = false; // set once the QA preview settings have been touched
const stop = message => {
  console.error(`\nSTOP: ${message}`);
  console.error(changed ? 'The QA preview settings were changed. Run `node scripts/qa/fairfile-casecore-qa.mjs down` to put them back.' : 'Nothing was changed.');
  process.exit(1);
};
const ok = message => console.log(`  ok  ${message}`);
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const cleanEnv = () => {
  const env = { ...process.env };
  for (const k of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CF_API_TOKEN', 'CF_API_KEY']) delete env[k];
  return env;
};
const run = (cmd, args, extra = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', env: { ...cleanEnv(), ...(extra.env ?? {}) }, cwd: extra.cwd, shell: process.platform === 'win32' });
  if (r.status !== 0) stop(`${cmd} ${args[0] ?? ''} failed`);
};

function loginToken() {
  for (const k of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CF_API_TOKEN']) {
    if (process.env[k]) stop(`${k} is set in this shell. Unset it; this script only uses your own \`wrangler login\`.`);
  }
  const r = spawnSync(npx, ['--no-install', 'wrangler', 'auth', 'token', '--json'], { env: cleanEnv(), encoding: 'utf8', shell: process.platform === 'win32' });
  const line = (r.stdout ?? '').trim().split('\n').reverse().find(l => l.trim().startsWith('{'));
  let parsed = null;
  try { parsed = JSON.parse(line); } catch { /* handled below */ }
  if (!parsed || parsed.type !== 'oauth' || !parsed.token) stop('not signed in with `npx wrangler login` (an API token or key is not accepted here)');
  return parsed.token;
}

async function cf(token, path, init = {}) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, {
    ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const body = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, result: body.result, errors: body.errors };
}

const host = v => { try { return new URL(v).hostname; } catch { return ''; } };

async function checkProject(token, { requireCleanPreview }) {
  console.log(`\nChecking the QA project ${QA_PROJECT} (read only)`);
  const p = await cf(token, `/pages/projects/${QA_PROJECT}`);
  if (!p.ok) stop(`could not read ${QA_PROJECT} (${p.status}). Is \`wrangler login\` on the right Cloudflare account?`);
  const project = p.result;
  const prod = project.deployment_configs?.production ?? {};
  const prev = project.deployment_configs?.preview ?? {};
  if (project.name !== QA_PROJECT || project.name === LIVE_PROJECT) stop('wrong project');
  ok(`project is ${project.name}`);
  if (JSON.stringify(project.domains) !== JSON.stringify(['cyfsa-navigator-staging.pages.dev'])) stop(`QA domains changed: ${project.domains}`);
  ok('only domain is cyfsa-navigator-staging.pages.dev (not cyfsanavigator.com)');
  if (project.production_branch !== QA_PRODUCTION_BRANCH) stop('QA production branch changed');
  if (BRANCH === project.production_branch) stop('the preview branch is the production branch');
  ok(`upload branch "${BRANCH}" is a preview, not production`);
  for (const [name, cfg] of [['production', prod], ['preview', prev]]) {
    if (cfg.env_vars?.FIREBASE_PROJECT_ID?.value !== QA_FIREBASE) stop(`${name} Firebase is not ${QA_FIREBASE}`);
  }
  ok(`Firebase is the test project ${QA_FIREBASE} (production and preview)`);
  if (host(prod.env_vars?.STAGING_SUPABASE_URL?.value) !== host(QA_SUPABASE_URL)) stop('QA production database is not the QA one');
  if (prod.d1_databases?.LEGAL_KB_DB?.id !== QA_LEGAL_KB_DB) stop('QA law library database changed');
  ok(`QA database is ${host(QA_SUPABASE_URL)}; law library D1 is ${QA_LEGAL_KB_DB}`);
  const modelKeys = Object.keys(prev.env_vars ?? {}).filter(k => MODEL_KEY.test(k));
  if (modelKeys.length) stop(`the QA preview holds a model key: ${modelKeys.join(', ')}`);
  ok('preview holds no AI key');
  if (Object.keys(prev.services ?? {}).length || Object.keys(prev.queue_producers ?? {}).length) stop('the QA preview has a Worker service or queue bound');
  ok('preview has no queue and no Worker service');
  if (Object.keys(prev.r2_buckets ?? {}).length || Object.keys(prev.kv_namespaces ?? {}).length || Object.keys(prev.durable_object_namespaces ?? {}).length) stop('the QA preview has file storage (R2, KV or Durable Objects) bound');
  ok('preview has no R2, KV or Durable Object storage');
  const d1 = prev.d1_databases ?? {};
  const allowed = requireCleanPreview ? ['CAMPAIGN_DB', 'TRAFFIC_DB'] : ['CAMPAIGN_DB', 'TRAFFIC_DB', 'LEGAL_KB_DB'];
  const extra = Object.keys(d1).filter(k => !allowed.includes(k));
  if (extra.length) stop(`the QA preview has an unexpected database: ${extra.join(', ')}`);
  if (d1.CAMPAIGN_DB && d1.CAMPAIGN_DB.id !== prod.d1_databases?.CAMPAIGN_DB?.id) stop('the QA preview campaign database is not the QA one');
  if (d1.LEGAL_KB_DB && d1.LEGAL_KB_DB.id !== QA_LEGAL_KB_DB) stop('the QA preview law library is not the QA one');
  if (prev.env_vars?.STAGING_SUPABASE_URL && host(prev.env_vars.STAGING_SUPABASE_URL.value) !== host(QA_SUPABASE_URL)) stop('the QA preview points at a database that is not the QA one');
  ok(`preview D1 databases: ${Object.entries(d1).map(([k, v]) => `${k}=${v.id}`).join(', ') || 'none'}`);
  if (requireCleanPreview) {
    const already = Object.keys(WALKTHROUGH_VARS).filter(k => k !== 'ANALYZER_ENABLED' && k !== 'CASE_ASSESSMENT_BROWSER_ENABLED' && prev.env_vars?.[k]);
    if (prev.env_vars?.[WALKTHROUGH_SECRET] || already.includes('STAGING_SUPABASE_URL')) stop('the QA preview already points at a database; run `down` first');
    if (already.length) stop(`walkthrough settings are already on the preview (${already.join(', ')}); run \`down\` first`);
  }
  return { project, prev };
}

async function checkQaDatabaseKey() {
  const key = process.env.QA_SUPABASE_SERVICE_ROLE_KEY;
  if (!key) stop('set QA_SUPABASE_SERVICE_ROLE_KEY (the QA project ebdnxzcvcyogjaiqydkt service key) in this shell first');
  const r = await fetch(`${QA_SUPABASE_URL}/rest/v1/navigator_paid_sessions?select=id&limit=1`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!r.ok) stop('QA_SUPABASE_SERVICE_ROLE_KEY does not open the QA database');
  ok(`QA_SUPABASE_SERVICE_ROLE_KEY opens the QA database ${host(QA_SUPABASE_URL)}`);
  return key;
}

async function qaFirebaseConfig() {
  const read = async (origin, p) => { const r = await fetch(origin + p, { redirect: 'error', signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(String(r.status)); return r.text(); };
  const html = await read(QA_ORIGIN, '/');
  const js = await read(QA_ORIGIN, html.match(/src="(\/assets\/index-[\w-]+\.js)"/)[1]);
  const c = JSON.parse([...js.matchAll(/\{"apiKey":"[^"{}]+"[^{}]*\}/g)].map(m => m[0]).find(x => JSON.parse(x).projectId === QA_FIREBASE) || '{}');
  if (c.projectId !== QA_FIREBASE || c.authDomain !== `${QA_FIREBASE}.firebaseapp.com` || !/^AIza[\w-]+$/.test(c.apiKey) || !/^1:\d+:web:[\da-f]+$/.test(c.appId)) stop('could not verify the test Firebase web settings from the QA site');
  ok(`test Firebase web settings read from ${QA_ORIGIN}`);
  return { apiKey: c.apiKey, appId: c.appId, projectId: c.projectId, authDomain: c.authDomain };
}

async function up() {
  if (!existsSync('package.json') || !existsSync('e2e/qa/fairfile-casecore.qa.spec.ts')) stop('run this from the repository root on branch qa/fairfile-casecore');
  if (!existsSync('node_modules/.bin/wrangler') && !existsSync('node_modules/.bin/wrangler.cmd')) stop('run `npm ci --ignore-scripts` first');
  const token = loginToken();
  const { prev } = await checkProject(token, { requireCleanPreview: true });
  const serviceKey = await checkQaDatabaseKey();
  const firebase = await qaFirebaseConfig();

  console.log('\nBuilding with the Binder case review switched on');
  const buildEnv = { VITE_STAGING_FIREBASE_CONFIG: JSON.stringify(firebase), VITE_CASE_ASSESSMENT_BROWSER_ENABLED: 'true' };
  run(npx, ['--no-install', 'vite', 'build'], { env: buildEnv });
  run('node', ['scripts/prerender.mjs'], { env: buildEnv });
  run(npx, ['--no-install', 'wrangler', 'pages', 'functions', 'build', 'functions', '--outdir=dist/_worker.js', '--build-output-directory=dist', '--compatibility-date=2026-11-04']);

  // Save the preview's current plain settings so `down` can put back exactly what was there.
  const original = Object.fromEntries(Object.entries(prev.env_vars ?? {}).filter(([, v]) => v?.type === 'plain_text').map(([k, v]) => [k, v.value]));
  writeFileSync(STATE_FILE, JSON.stringify({ savedAt: new Date().toISOString(), original, hadLegalKb: Boolean(prev.d1_databases?.LEGAL_KB_DB) }, null, 2));

  console.log('\nAdding the walkthrough settings to the QA preview only');
  const env_vars = Object.fromEntries(Object.entries(WALKTHROUGH_VARS).map(([k, v]) => [k, { type: 'plain_text', value: v }]));
  env_vars[WALKTHROUGH_SECRET] = { type: 'secret_text', value: serviceKey };
  changed = true;
  const patched = await cf(token, `/pages/projects/${QA_PROJECT}`, { method: 'PATCH', body: JSON.stringify({ deployment_configs: { preview: { env_vars, d1_databases: { LEGAL_KB_DB: { id: QA_LEGAL_KB_DB } } } } }) });
  if (!patched.ok) stop(`could not update the QA preview settings (${patched.status}); run \`down\``);
  await checkProject(token, { requireCleanPreview: false }); // still QA-only, still no AI key, queue or storage
  ok('walkthrough settings added to the preview; production settings untouched');

  console.log(`\nUploading to ${QA_PROJECT}, preview branch ${BRANCH}`);
  const dir = mkdtempSync(join(tmpdir(), 'qa-fairfile-'));
  cpSync('dist', dir, { recursive: true });
  if (readdirSync(dir).some(f => /^wrangler\.(toml|json|jsonc)$/.test(f))) stop('a Wrangler config file is in the upload; it would replace the project settings');
  const sha = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const wrangler = join(process.cwd(), 'node_modules', '.bin', process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler');
  // Quoted on Windows, where the command runs through cmd.exe and a folder name can hold a space.
  run(process.platform === 'win32' ? `"${wrangler}"` : wrangler, ['pages', 'deploy', '.', `--project-name=${QA_PROJECT}`, `--branch=${BRANCH}`, `--commit-hash=${sha}`, '--commit-dirty=false'], { cwd: dir });
  rmSync(dir, { recursive: true, force: true });

  const page = await fetch(QA_BASE_URL, { signal: AbortSignal.timeout(30000) }).catch(() => null);
  console.log(`\nDone. QA preview: ${QA_BASE_URL} (${page?.ok ? 'loads' : 'not answering yet, give it a minute'})`);
  console.log('Next: tell Claude it is up for the hosted walkthrough, or run `node scripts/qa/fairfile-casecore-qa.mjs test` here.');
  console.log('Afterwards: node scripts/qa/fairfile-casecore-qa.mjs down');
}

async function test() {
  const serviceKey = await checkQaDatabaseKey();
  const firebase = await qaFirebaseConfig();
  const h = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  const identity = p => `https://identitytoolkit.googleapis.com/v1/${p}?key=${firebase.apiKey}`;
  const post = (url, body, headers = { 'Content-Type': 'application/json' }) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  // Two fictional accounts on the test Firebase project, each with a 2-hour QA-only plan: the walkthrough's, and a
  // second one that must not see any of the first one's cases, files or chat.
  const accounts = [];
  const cleanup = async () => {
    for (const a of accounts) {
      if (a.session) await fetch(`${QA_SUPABASE_URL}/rest/v1/navigator_paid_sessions?id=eq.${a.session}`, { method: 'PATCH', headers: h, body: JSON.stringify({ revoked_at: new Date().toISOString(), revocation_reason: 'qa walkthrough finished' }) });
      const again = await (await post(identity('accounts:signInWithPassword'), { email: a.email, password: a.password, returnSecureToken: true })).json();
      const del = await post(identity('accounts:delete'), { idToken: again.idToken });
      ok(`test plan revoked and test account ${a.label} deleted: ${del.ok}`);
    }
  };
  for (const label of ['one', 'two']) {
    const email = `qa-fairfile-local-${randomBytes(4).toString('hex')}@example.com`;
    const password = randomBytes(18).toString('base64url');
    const signUp = await post(identity('accounts:signUp'), { email, password, returnSecureToken: true });
    const account = await signUp.json();
    if (!signUp.ok || !account.localId) { await cleanup(); stop('the test Firebase project would not create a test account'); }
    const entry = { label, email, password, uid: account.localId, idToken: account.idToken, session: null };
    accounts.push(entry);
    const session = randomUUID();
    const plan = await post(`${QA_SUPABASE_URL}/rest/v1/navigator_paid_sessions`, { id: session, firebase_uid: entry.uid, email, tier: 'Pro', expires_at: new Date(Date.now() + 2 * 3600_000).toISOString() }, h);
    if (!plan.ok) { await cleanup(); stop('could not add the QA-only test plan'); }
    entry.session = session;
  }
  ok('two fictional test accounts, each with a 2-hour QA-only plan');
  const [one, two] = accounts;
  const result = spawnSync(npx, ['--no-install', 'playwright', 'test', '--config=e2e/qa/playwright.qa.config.ts'], {
    stdio: 'inherit', shell: process.platform === 'win32',
    env: {
      ...cleanEnv(), QA_BASE_URL, QA_EMAIL: one.email, QA_PASSWORD: one.password, QA_UID: one.uid, QA_SESSION: one.session,
      QA_OTHER_EMAIL: two.email, QA_OTHER_PASSWORD: two.password, QA_OTHER_UID: two.uid, QA_OTHER_SESSION: two.session, QA_OTHER_ID_TOKEN: two.idToken,
    },
  });
  await cleanup();
  console.log(result.status === 0 ? '\nWALKTHROUGH PASSED' : '\nWALKTHROUGH FAILED');
  process.exit(result.status ?? 1);
}

async function down() {
  const token = loginToken();
  changed = true;
  console.log(`\nDeleting preview uploads on branch ${BRANCH} of ${QA_PROJECT}`);
  const list = await cf(token, `/pages/projects/${QA_PROJECT}/deployments?env=preview&per_page=25`);
  if (!list.ok) stop('could not list QA preview uploads');
  const ours = (list.result ?? []).filter(d => d.environment === 'preview' && d.deployment_trigger?.metadata?.branch === BRANCH);
  for (const d of ours) {
    const r = await cf(token, `/pages/projects/${QA_PROJECT}/deployments/${d.id}?force=true`, { method: 'DELETE' });
    ok(`preview upload ${d.id.slice(0, 8)} deleted: ${r.ok}`);
  }
  if (!ours.length) ok('no preview upload on this branch');

  console.log('\nPutting the QA preview settings back');
  const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { original: { ANALYZER_ENABLED: 'false' }, hadLegalKb: false };
  const env_vars = {};
  for (const k of [...Object.keys(WALKTHROUGH_VARS), WALKTHROUGH_SECRET]) {
    env_vars[k] = k in state.original ? { type: 'plain_text', value: state.original[k] } : null;
  }
  const body = { deployment_configs: { preview: { env_vars, ...(state.hadLegalKb ? {} : { d1_databases: { LEGAL_KB_DB: null } }) } } };
  const r = await cf(token, `/pages/projects/${QA_PROJECT}`, { method: 'PATCH', body: JSON.stringify(body) });
  if (!r.ok) stop(`could not restore the QA preview settings (${r.status}); run \`down\` again`);
  const prev = r.result.deployment_configs.preview;
  const left = [...Object.keys(WALKTHROUGH_VARS), WALKTHROUGH_SECRET].filter(k => !(k in state.original) && prev.env_vars?.[k]);
  if (left.length || (!state.hadLegalKb && prev.d1_databases?.LEGAL_KB_DB)) stop(`settings still on the preview: ${left.join(', ') || 'LEGAL_KB_DB'}`);
  ok(`preview settings restored (ANALYZER_ENABLED=${prev.env_vars?.ANALYZER_ENABLED?.value})`);
  await checkProject(token, { requireCleanPreview: true });
  rmSync(STATE_FILE, { force: true });
  console.log('\nDone. The QA preview is back to how it was.');
}

export { checkProject };
const command = import.meta.url === pathToFileURL(process.argv[1] ?? '').href ? process.argv[2] : null;
if (command === null) { /* imported */ } else if (command === 'check') {
  await checkProject(loginToken(), { requireCleanPreview: true });
  if (process.env.QA_SUPABASE_SERVICE_ROLE_KEY) await checkQaDatabaseKey();
  console.log('\nAll checks passed. Nothing was changed.');
} else if (command === 'up') await up();
else if (command === 'test') await test();
else if (command === 'down') await down();
else { console.log('Usage: node scripts/qa/fairfile-casecore-qa.mjs check|up|test|down'); process.exit(1); }
