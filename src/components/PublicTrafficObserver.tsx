import { useEffect, useRef, useState } from 'react';
import { TRAFFIC_CONSENT_EVENT } from '../../shared/trafficAnalytics';
import { discardTrafficTab, observePublicTraffic, rememberTrafficLanding, TRAFFIC_CHOICE_KEY } from '../lib/trafficAnalytics';

type User = { uid: string; getIdToken(): Promise<string> };
export default function PublicTrafficObserver({ path, user }: { path: string; user?: User | null }) {
  const [version, setVersion] = useState(0);
  const priorUid = useRef<string | null | undefined>(undefined); // memory only; never sent to analytics
  const userRef = useRef(user);
  userRef.current = user;
  const uid = user === undefined ? undefined : user?.uid ?? null;
  useEffect(() => {
    rememberTrafficLanding();
    const changed = () => setVersion(x => x + 1);
    const onStorage = (e: StorageEvent) => { if (e.key === TRAFFIC_CHOICE_KEY || e.key === null) changed(); };
    window.addEventListener(TRAFFIC_CONSENT_EVENT, changed);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(TRAFFIC_CONSENT_EVENT, changed);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  useEffect(() => {
    if (uid === undefined) return; // wait for the existing auth listener, without blocking the page
    if (priorUid.current !== undefined && priorUid.current !== uid) discardTrafficTab();
    priorUid.current = uid;
    return observePublicTraffic(path, uid ? () => userRef.current?.uid === uid ? userRef.current.getIdToken() : Promise.resolve('') : undefined);
  }, [path, version, uid]);
  return null;
}
