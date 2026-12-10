// TypeScript declarations for Screen Orientation API
declare global {
  interface ScreenOrientation {
    lock(orientation: OrientationLockType): Promise<void>;
  }
}

export type OrientationLockType =
  | 'any'
  | 'natural'
  | 'landscape'
  | 'portrait'
  | 'portrait-primary'
  | 'portrait-secondary'
  | 'landscape-primary'
  | 'landscape-secondary';

export function getCurrentOrientation(): string {
  if (typeof screen !== 'undefined' && screen.orientation?.type) {
    return screen.orientation.type;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(orientation: portrait)').matches ? 'portrait-primary' : 'landscape-primary';
  }
  if (typeof window !== 'undefined' && typeof (window as { orientation?: number }).orientation === 'number') {
    return Math.abs((window as { orientation: number }).orientation) === 90 ? 'landscape-primary' : 'portrait-primary';
  }
  return 'portrait-primary';
}

export function canLockPortraitOrientation(): boolean {
  return typeof screen !== 'undefined' && typeof screen.orientation?.lock === 'function';
}

export async function lockPortraitOrientation(): Promise<boolean> {
  if (typeof document !== 'undefined') {
    const docEl = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };
    try {
      if (typeof docEl?.requestFullscreen === 'function') {
        await docEl.requestFullscreen();
      } else if (typeof docEl?.webkitRequestFullscreen === 'function') {
        await docEl.webkitRequestFullscreen();
      }
    } catch {
      // Fullscreen may be unsupported or blocked (e.g. iOS Safari); still attempt orientation lock.
    }
  }

  try {
    if (canLockPortraitOrientation()) {
      await screen.orientation.lock('portrait-primary');
      return true;
    }
  } catch {
    // Orientation lock is unsupported or rejected without fullscreen/user policy support.
  }
  return false;
}
