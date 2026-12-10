import { Button } from '@wbcnc/ui/components/button';
import { Lock, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { isMobile } from 'react-device-detect';
import { canLockPortraitOrientation, getCurrentOrientation, lockPortraitOrientation } from './orientation-utils';

function useOrientation() {
  const [orientation, setOrientation] = useState<string>(getCurrentOrientation);

  useEffect(() => {
    // Only run on mobile devices
    if (!isMobile) return;

    const updateOrientation = () => {
      setOrientation(getCurrentOrientation());
    };

    updateOrientation();

    const orientationTarget = typeof screen !== 'undefined' ? screen.orientation : undefined;
    const mediaQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(orientation: portrait)') : null;

    if (orientationTarget && typeof orientationTarget.addEventListener === 'function') {
      orientationTarget.addEventListener('change', updateOrientation);
    }
    if (mediaQuery) {
      if (typeof mediaQuery.addEventListener === 'function') {
        mediaQuery.addEventListener('change', updateOrientation);
      } else if (typeof mediaQuery.addListener === 'function') {
        mediaQuery.addListener(updateOrientation);
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('orientationchange', updateOrientation);
    }

    return () => {
      if (orientationTarget && typeof orientationTarget.removeEventListener === 'function') {
        orientationTarget.removeEventListener('change', updateOrientation);
      }
      if (mediaQuery) {
        if (typeof mediaQuery.removeEventListener === 'function') {
          mediaQuery.removeEventListener('change', updateOrientation);
        } else if (typeof mediaQuery.removeListener === 'function') {
          mediaQuery.removeListener(updateOrientation);
        }
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('orientationchange', updateOrientation);
      }
    };
  }, []);

  return orientation;
}

function OrientationOverlay() {
  return (
    <div className="fixed inset-0 bg-black/90 flex items-center justify-center z-50">
      <div className="text-center text-white p-8 mx-auto">
        <div className="mb-6">
          <RotateCcw className="w-16 h-16 mx-auto mb-4 animate-spin" style={{ animationDuration: '3s' }} />
        </div>
        <h2 className="text-2xl font-bold mb-4">Please Rotate Your Device and Lock Rotation</h2>
        <p className="text-lg mb-6">Portrait orientation is required to maintain consistent camera stream resolution.</p>
        <PortraitLockButton />
      </div>
    </div>
  );
}

export function PortraitOrientation() {
  const orientation = useOrientation();

  // On desktop, render nothing
  if (!isMobile) {
    return null;
  }

  // On mobile, show overlay if orientation lock failed and device is in landscape
  const shouldShowOverlay = orientation.includes('landscape');

  return shouldShowOverlay ? <OrientationOverlay /> : null;
}

export function PortraitLockButton() {
  async function handleClick() {
    await lockPortraitOrientation();
  }
  if (!isMobile || !canLockPortraitOrientation()) return null;
  return (
    <Button onClick={handleClick} className="text-xl px-12 py-6">
      <Lock className="w-8 h-8 mr-3" />
      Lock to Portrait
    </Button>
  );
}
