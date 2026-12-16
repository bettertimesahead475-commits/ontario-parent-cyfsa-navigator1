// Route tests that script the free-scan RPCs for one entitlement: the demonstration-document binding (`fdd:` keys,
// ../../functions/api/_free-trial.ts) is answered here as a first free document, so each test's own mock sees only
// the calls it scripts. The PostgreSQL run (tests/devin/free-trial-entitlements.pg.test.ts) covers the binding itself.
type Rpc = (name: string, args: Record<string, unknown>) => unknown;

export function withDemoDocument<T>(rpc: T): T {
  const bound = new Map<string, string>();
  const held = new Set<string>();
  const inner = rpc as unknown as Rpc;
  const wrapped = async (name: string, args: Record<string, unknown>) => {
    const key = typeof args?.p_uid === 'string' ? args.p_uid : '';
    if (!key.startsWith('fdd:')) return inner(name, args);
    const doc = String(args.p_request);
    if (name === 'free_reserve_scan') {
      const chosen = bound.get(key);
      if (chosen === undefined) { bound.set(key, doc); held.add(key); return { status: 'reserved', reservation_id: `demo_${doc}`, used: 1 }; }
      if (chosen !== doc) return { status: 'limit', reservation_id: null, used: 1 };
      return held.has(key) ? { status: 'joined', reservation_id: null, used: 1 } : { status: 'consumed', reservation_id: null, used: 1 };
    }
    if (name === 'free_finalize_scan') {
      if (bound.get(key) !== doc) return { status: 'missing' };
      held.delete(key);
      return { status: 'consumed' };
    }
    if (name === 'free_release_scan' && held.has(key) && bound.get(key) === doc && args.p_reservation_id === `demo_${doc}`) {
      held.delete(key);
      bound.delete(key);
      return { status: 'released' };
    }
    return { status: 'noop' };
  };
  return wrapped as unknown as T;
}
