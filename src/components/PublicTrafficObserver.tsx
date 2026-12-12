import { useEffect, useState } from 'react';
import { TRAFFIC_CONSENT_EVENT } from '../../shared/trafficAnalytics';
import { observePublicTraffic, rememberTrafficLanding, TRAFFIC_CHOICE_KEY } from '../lib/trafficAnalytics';

export default function PublicTrafficObserver({ path }: { path: string }) {
  const [version, setVersion] = useState(0);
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
  useEffect(() => observePublicTraffic(path), [path, version]);
  return null;
}
