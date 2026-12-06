// Contract test for the pending credit RPCs, run against a DISPOSABLE Postgres (CI service container only).
// Calls every reserve / release / finalize path as service_role, the role the application uses.
// SQL is sent on stdin and values are bound as psql variables (:'name'), never concatenated into the statement.
// Usage: DATABASE_URL=postgres://... node scripts/isolated-rpc-contract.mjs
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

// Absolute path, so the command is not resolved through PATH.
const PSQL = process.env.PSQL_BIN ?? '/usr/bin/psql';
if (!PSQL.startsWith('/') || !existsSync(PSQL)) {
  console.error(`Refusing to run: psql not found at absolute path ${PSQL}. Set PSQL_BIN.`);
  process.exit(2);
}

const url = process.env.DATABASE_URL;
if (!url || !/^postgres(ql)?:\/\/([^@/]+@)?(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error('Refusing to run: DATABASE_URL must point at a local disposable database.');
  process.exit(2);
}

// Runs one statement that returns a single jsonb value. Values come from `vars` and are bound by psql.
const query = (statement, vars = {}) => {
  const args = ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1'];
  for (const [name, value] of Object.entries(vars)) args.push('-v', `${name}=${value}`);
  args.push(url);
  const out = execFileSync(PSQL, args, {
    input: `set role service_role;\n${statement}\n`,
    encoding: 'utf8',
  }).trim();
  return JSON.parse(out);
};

const paidReserve = (session, request, granted) =>
  query(`select public.paid_reserve_credit(:'session', :'request', 'total', ${Number(granted)}, now(), '15 minutes'::interval, '60 seconds'::interval);`, { session, request });
const paidRelease = (session, request, reservationId) =>
  query(`select public.paid_release_credit(:'session', :'request', :'reservation', now());`, { session, request, reservation: reservationId });
const paidFinalize = (session, request) =>
  query(`select public.paid_finalize_credit(:'session', :'request', now());`, { session, request });
const freeReserve = (uid, request, limit) =>
  query(`select public.free_reserve_scan(:'uid', :'request', ${Number(limit)}, now(), '15 minutes'::interval);`, { uid, request });
const freeFinalize = (uid, request) =>
  query(`select public.free_finalize_scan(:'uid', :'request', now());`, { uid, request });

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures.push(name);
};

// Paid lane: a session with 1 granted credit, and another with 2.
const S1 = 'sess-ci-paid-1';
const r1 = paidReserve(S1, 'req-ci-paid-1', 1);
check('paid: first claim reserves with a reservation id', r1.status === 'reserved' && typeof r1.reservation_id === 'string', JSON.stringify(r1));

const r1Again = paidReserve(S1, 'req-ci-paid-1', 1);
check('paid: duplicate claim while held is not reserved again', ['joined', 'in_progress'].includes(r1Again.status), JSON.stringify(r1Again));

const rel = paidRelease(S1, 'req-ci-paid-1', r1.reservation_id);
check('paid: release of the owning reservation returns the unit', rel.status === 'released', JSON.stringify(rel));

const relAgain = paidRelease(S1, 'req-ci-paid-1', r1.reservation_id);
check('paid: second release of the same reservation is a noop', relAgain.status === 'noop', JSON.stringify(relAgain));

const r2 = paidReserve(S1, 'req-ci-paid-1', 1);
// The reservation id is deterministic per (session, request), so a re-reserve returns the same id.
// The property that matters is that the released unit is counted once, not twice.
check('paid: after release the same request reserves again, counted once', r2.status === 'reserved' && r2.reservation_id === r1.reservation_id && r2.counter_used === 1, JSON.stringify(r2));

const fin = paidFinalize(S1, 'req-ci-paid-1');
check('paid: finalize consumes the reservation', fin.status === 'consumed', JSON.stringify(fin));

const afterFinal = paidReserve(S1, 'req-ci-paid-1', 1);
check('paid: a consumed request does not reserve again', afterFinal.status === 'consumed', JSON.stringify(afterFinal));

const S2 = 'sess-ci-paid-2';
const a = paidReserve(S2, 'req-ci-paid-2a', 1);
check('paid limit: first analysis within the grant reserves', a.status === 'reserved', JSON.stringify(a));
paidFinalize(S2, 'req-ci-paid-2a');
const b = paidReserve(S2, 'req-ci-paid-2b', 1);
check('paid limit: a second analysis beyond the grant is refused', b.status === 'limit', JSON.stringify(b));

// Free lane: one lifetime free scan per account.
const U = 'uid-ci-free-1';
const f1 = freeReserve(U, 'freereq-ci-1', 1);
check('free: first scan reserves', f1.status === 'reserved' && typeof f1.reservation_id === 'string', JSON.stringify(f1));
const f2 = freeReserve(U, 'freereq-ci-2', 1);
check('free: a concurrent second scan is not reserved while the first is held', f2.status !== 'reserved', JSON.stringify(f2));
const ff = freeFinalize(U, 'freereq-ci-1');
check('free: finalize consumes the scan', ff.status === 'consumed', JSON.stringify(ff));
const f3 = freeReserve(U, 'freereq-ci-3', 1);
check('free: after the one free scan is used, the limit holds', f3.status === 'limit', JSON.stringify(f3));

if (failures.length) {
  console.error(`\n${failures.length} contract check(s) failed: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nAll credit RPC contract checks passed on the disposable database.');
