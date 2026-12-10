import { useCallback, useEffect, useRef, useState } from 'react';

function isWakeLockSupported(): boolean {
  return typeof navigator !== 'undefined' && 'wakeLock' in navigator && typeof navigator.wakeLock?.request === 'function';
}

/** Keeps the screen awake while the component is mounted (where the Screen Wake Lock API is available). */
export function useWakeLock() {
  const isSupported = isWakeLockSupported();
  const [wakeLock, setWakeLock] = useState<WakeLockSentinel | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const unmountedRef = useRef(false);
  const requestingRef = useRef(false);

  const requestWakeLock = useCallback(() => {
    // Unsupported browsers and insecure origins don't have navigator.wakeLock.
    if (!isSupported || unmountedRef.current || requestingRef.current || wakeLockRef.current) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

    requestingRef.current = true;
    navigator.wakeLock
      .request('screen')
      .then(wl => {
        requestingRef.current = false;
        if (unmountedRef.current) {
          // Granted after unmount; nobody would release it otherwise.
          wl.release().catch(console.error);
          return;
        }
        console.log('got wake lock');
        wakeLockRef.current = wl;
        setWakeLock(wl);
        wl.addEventListener('release', () => {
          console.log('Screen Wake Lock was released.');
          if (wakeLockRef.current === wl) wakeLockRef.current = null;
          setWakeLock(prev => (prev === wl ? null : prev));
        });
      })
      .catch(err => {
        requestingRef.current = false;
        console.error(err);
      });
  }, [isSupported]);

  useEffect(() => {
    unmountedRef.current = false;
    requestWakeLock();

    const handleVisibilityChange = () => {
      if (!unmountedRef.current && document.visibilityState === 'visible' && !wakeLockRef.current) {
        requestWakeLock();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      unmountedRef.current = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      wakeLockRef.current?.release().catch(console.error);
      wakeLockRef.current = null;
      setWakeLock(null);
    };
  }, [requestWakeLock]);

  return { wakeLock, requestWakeLock, isSupported };
}
