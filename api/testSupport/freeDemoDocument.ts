// Route tests that script the free-scan RPCs for one entitlement: the demonstration-document binding (`fdd:` keys,
// ../../functions/api/_free-trial.ts) is answered here as a first free document, so each test's own mock sees only
// the calls it scripts. The PostgreSQL run (tests/devin/free-trial-entitlements.pg.test.ts) covers the binding itself.
type Rpc = (name: string, args: Record<string, unknown>) => unknown;

export function withDemoDocument<T>(rpc: T): T {
  const bound = new Map<string, string>();
  const inner = rpc as unknown as Rpc;
  const wrapped = async (name: string, args: Record<string, unknown>) => {
    const key = typeof args?.p_uid === 'string' ? args.p_uid : '';
    if (!key.startsWith('fdd:')) return inner(name, args);
    const doc = String(args.p_request);
    if (name === 'free_reserve_scan') {
      const held = bound.get(key);
      if (held === undefined) { bound.set(key, doc); return { status: 'reserved', reservation_id: `demo_${doc}`, used: 1 }; }
      return held === doc ? { status: 'consumed', reservation_id: null, used: 1 } : { status: 'limit', reservation_id: null, used: 1 };
    }
    if (name === 'free_finalize_scan') return { status: bound.get(key) === doc ? 'consumed' : 'missing' };
    return { status: 'noop' };
  };
  return wrapped as unknown as T;
}
