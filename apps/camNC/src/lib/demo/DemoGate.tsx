import { useEffect, useRef, type ReactNode } from 'react';

/**
 * Stands in for SettingsSyncGate in demo mode and in the desktop app: nothing is loaded from or uploaded to an
 * account, the settings on this device are used as they are.
 */
export function DemoGate({ children, onReady }: { children: ReactNode; onReady?: () => void }) {
  const readyCalled = useRef(false);

  useEffect(() => {
    if (readyCalled.current) return;
    readyCalled.current = true;
    onReady?.();
  }, [onReady]);

  return children;
}
