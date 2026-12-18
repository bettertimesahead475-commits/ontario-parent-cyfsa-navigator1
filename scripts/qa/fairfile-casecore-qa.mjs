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
// Each tool runs as `node <its own script>` from this checkout's node_modules, never through npx, npx.cmd or a shell,
// so Windows needs no cmd.exe quoting and PowerShell's script policy does not apply.
const BINS = { wrangler: 'node_modules/wrangler/bin/wrangler.js', vite: 'node_modules/vite/bin/vite.js', playwright: 'node_modules/@playwright/test/cli.js' };
const tool = name => {
  const file = join(process.cwd(), BINS[name]);
  if (!existsSync(file)) stop(`${BINS[name]} is missing. Run \`npm.cmd ci --ignore-scripts\` (Windows) or \`npm ci --ignore-scripts\` in this folder first.`);
  return file;
};
const cleanEnv = () => {
  const env = { ...process.env };
  for (const k of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CF_API_TOKEN', 'CF_API_KEY']) delete env[k];
  return env;
};
const run = (name, args, extra = {}) => {
  const script = name === 'node' ? args.shift() : tool(name);
  const r = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit', env: { ...cleanEnv(), ...(extra.env ?? {}) }, cwd: extra.cwd });
  if (r.status !== 0) stop(`${name} ${args[0] ?? ''} failed`);
};

/** Reads `wrangler auth token --json` (Wrangler 4.167 prints it as indented JSON over several lines, CRLF on Windows). */
function parseAuthJson(stdout) {
  const text = String(stdout ?? '').replace(/\r/g, '');
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first < 0 || last < first) return null;
  try { return JSON.parse(text.slice(first, last + 1)); } catch { return null; }
}

function loginToken() {
  for (const k of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CF_API_TOKEN']) {
    if (process.env[k]) stop(`${k} is set in this shell. Unset it; this script only uses your own \`wrangler login\`.`);
  }
  const r = spawnSync(process.execPath, [tool('wrangler'), 'auth', 'token', '--json'], { env: { ...cleanEnv(), WRANGLER_SEND_METRICS: 'false' }, encoding: 'utf8' });
  // Never print stdout: on success it holds the sign-in token.
  if (r.error) stop(`could not start Wrangler (${r.error.code ?? 'unknown error'})`);
  if (r.status !== 0) {
    const notLoggedIn = /not logged in/i.test(r.stderr ?? '');
    stop(notLoggedIn
      ? 'Wrangler says this computer is not signed in. Run `npx.cmd wrangler login` (Windows) or `npx wrangler login` in this folder, then try again.'
      : `Wrangler could not read your sign-in (exit code ${r.status}). Run \`npx.cmd wrangler whoami\` in this folder to see why.`);
  }
  const parsed = parseAuthJson(r.stdout);
  if (!parsed) stop('Wrangler answered, but not with the sign-in details this script expects. Nothing was changed.');
  if (parsed.type !== 'oauth') stop(`Wrangler is using a ${parsed.type === 'api_key' ? 'global API key' : 'API token'}, not your own \`wrangler login\`; this script only accepts the login.`);
  if (typeof parsed.token !== 'string' || !parsed.token) stop('Wrangler reported a login but no token. Run `npx.cmd wrangler login` again.');
  ok('signed in to Cloudflare with your own `wrangler login`');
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

const QA_REF = host(QA_SUPABASE_URL).split('.')[0];

/** Headers for the QA database: a legacy service_role key (a JWT) goes in both headers, a new secret key in apikey only. */
const dbHeaders = key => (key.startsWith('eyJ') ? { apikey: key, Authorization: `Bearer ${key}` } : { apikey: key });

/** What kind of key this is, from its shape and, for a JWT, its public claims. Never returns or prints the key. */
function describeKey(key) {
  if (key.startsWith('sb_secret_')) return { ok: true, kind: 'secret key' };
  if (key.startsWith('sb_publishable_')) return { ok: false, why: 'this is the publishable key; use the secret key (or the legacy service_role key)' };
  if (key.startsWith('eyJ')) {
    let claims = null;
    try { claims = JSON.parse(Buffer.from(key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch { /* below */ }
    if (!claims) return { ok: false, why: 'it looks like a legacy key but could not be read; copy it again' };
    if (claims.ref && claims.ref !== QA_REF) return { ok: false, why: `it belongs to Supabase project ${claims.ref}, not the QA project ${QA_REF}` };
    if (claims.role !== 'service_role') return { ok: false, why: `it is the ${claims.role ?? 'unknown'} key, not the service_role key` };
    return { ok: true, kind: 'legacy service_role key' };
  }
  if (/[<>]|service key from/i.test(key)) return { ok: false, why: 'it is still the placeholder text, not a key' };
  return { ok: false, why: `it does not look like a Supabase key (${key.length} characters, starting with neither sb_secret_ nor eyJ)` };
}

async function checkQaDatabaseKey() {
  const key = (process.env.QA_SUPABASE_SERVICE_ROLE_KEY ?? '').trim();
  if (!key) stop(`set QA_SUPABASE_SERVICE_ROLE_KEY (a secret key of the QA project ${QA_REF}) in this shell first`);
  const shape = describeKey(key);
  if (!shape.ok) stop(`QA_SUPABASE_SERVICE_ROLE_KEY was not used: ${shape.why}. Nothing was sent.`);
  let r;
  try {
    r = await fetch(`${QA_SUPABASE_URL}/rest/v1/navigator_paid_sessions?select=id&limit=1`, { headers: dbHeaders(key), signal: AbortSignal.timeout(20000) });
  } catch (e) {
    stop(`could not reach the QA database ${host(QA_SUPABASE_URL)} (${e?.name === 'TimeoutError' ? 'timed out' : e?.cause?.code ?? 'network error'})`);
  }
  // Only the status and the database's error code are shown, never the response body or the key.
  let code = '';
  if (!r.ok) { try { code = String((await r.json())?.code ?? ''); } catch { /* no JSON body */ } }
  const detail = `HTTP ${r.status}${code && /^[\w-]{1,12}$/.test(code) ? `, ${code}` : ''}`;
  if (r.status === 401 || (r.status === 403 && code !== '42501')) stop(`the QA database refused the key (${detail}): it is not a valid secret key for project ${QA_REF}. Copy the secret key from that project again.`);
  if (code === '42501') stop(`the key opened the QA database, but it may not read navigator_paid_sessions (${detail}). The key is not the problem; that table's permissions are.`);
  if (r.status === 404 || code === 'PGRST205' || code === '42P01') stop(`the key opened the QA database, but navigator_paid_sessions is missing there (${detail}). The key is not the problem.`);
  if (!r.ok) stop(`the QA database answered ${detail} for navigator_paid_sessions.`);
  ok(`QA_SUPABASE_SERVICE_ROLE_KEY (${shape.kind}) opens the QA database ${host(QA_SUPABASE_URL)} and reads navigator_paid_sessions`);

  // #305 keeps saved case files in the private case_documents bucket; without it the fresh-browser check cannot pass.
  let b;
  try {
    b = await fetch(`${QA_SUPABASE_URL}/storage/v1/bucket/case_documents`, { headers: dbHeaders(key), signal: AbortSignal.timeout(20000) });
  } catch (e) {
    stop(`could not reach QA file storage (${e?.name === 'TimeoutError' ? 'timed out' : e?.cause?.code ?? 'network error'})`);
  }
  let bucket = null;
  try { bucket = await b.json(); } catch { /* no JSON body */ }
  if (b.ok && bucket?.id === 'case_documents' && bucket.public === false) ok('QA file storage has the private case_documents bucket (#305)');
  else if (b.ok && bucket?.public !== false) stop('the QA case_documents bucket is public; it must be private.');
  else if (/not found/i.test(String(bucket?.error ?? bucket?.message ?? '')) || String(bucket?.statusCode) === '404') stop(`the QA project ${QA_REF} has no case_documents bucket yet (HTTP ${b.status}). Run #305's private-bucket SQL in that project's SQL Editor, then run this again.`);
  else stop(`could not confirm the private case_documents bucket in QA file storage (HTTP ${b.status}).`);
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
  for (const name of Object.keys(BINS)) tool(name);
  const token = loginToken();
  const { prev } = await checkProject(token, { requireCleanPreview: true });
  const serviceKey = await checkQaDatabaseKey();
  const firebase = await qaFirebaseConfig();

  console.log('\nBuilding with the Binder case review switched on');
  const buildEnv = { VITE_STAGING_FIREBASE_CONFIG: JSON.stringify(firebase), VITE_CASE_ASSESSMENT_BROWSER_ENABLED: 'true' };
  run('vite', ['build'], { env: buildEnv });
  run('node', ['scripts/prerender.mjs'], { env: buildEnv });
  run('wrangler', ['pages', 'functions', 'build', 'functions', '--outdir=dist/_worker.js', '--build-output-directory=dist', '--compatibility-date=2026-11-04']);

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
  run('wrangler', ['pages', 'deploy', '.', `--project-name=${QA_PROJECT}`, `--branch=${BRANCH}`, `--commit-hash=${sha}`, '--commit-dirty=false'], { cwd: dir });
  rmSync(dir, { recursive: true, force: true });

  const page = await fetch(QA_BASE_URL, { signal: AbortSignal.timeout(30000) }).catch(() => null);
  console.log(`\nDone. QA preview: ${QA_BASE_URL} (${page?.ok ? 'loads' : 'not answering yet, give it a minute'})`);
  console.log('Next: tell Claude it is up for the hosted walkthrough, or run `node scripts/qa/fairfile-casecore-qa.mjs test` here.');
  console.log('Afterwards: node scripts/qa/fairfile-casecore-qa.mjs down');
}

async function test() {
  const serviceKey = await checkQaDatabaseKey();
  const firebase = await qaFirebaseConfig();
  const h = { ...dbHeaders(serviceKey), 'Content-Type': 'application/json', Prefer: 'return=minimal' };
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
  const result = spawnSync(process.execPath, [tool('playwright'), 'test', '--config=e2e/qa/playwright.qa.config.ts'], {
    stdio: 'inherit',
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

export { checkProject, checkQaDatabaseKey, describeKey, loginToken, parseAuthJson };
const command = import.meta.url === pathToFileURL(process.argv[1] ?? '').href ? process.argv[2] : null;
if (command === null) { /* imported */ } else if (command === 'check') {
  await checkProject(loginToken(), { requireCleanPreview: true });
  if (process.env.QA_SUPABASE_SERVICE_ROLE_KEY) await checkQaDatabaseKey();
  console.log('\nAll checks passed. Nothing was changed.');
} else if (command === 'up') await up();
else if (command === 'test') await test();
else if (command === 'down') await down();
else { console.log('Usage: node scripts/qa/fairfile-casecore-qa.mjs check|up|test|down'); process.exit(1); }
