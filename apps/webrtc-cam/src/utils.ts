import { useEffect, useState } from 'react';

let activeCameraLabel: string | null = null;
const cameraLabelListeners = new Set<(label: string | null) => void>();

function setActiveCameraLabel(label: string | null) {
  activeCameraLabel = label;
  for (const listener of cameraLabelListeners) {
    listener(label);
  }
}

export function resetActiveCameraLabel() {
  setActiveCameraLabel(null);
}

export function isPortraitOrientation(): boolean {
  if (typeof screen !== 'undefined' && screen.orientation?.type) {
    return screen.orientation.type.startsWith('portrait');
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(orientation: portrait)').matches;
  }
  if (typeof window !== 'undefined') {
    return window.innerHeight >= window.innerWidth;
  }
  return true;
}

export function getCameraVideoConstraints(portrait = isPortraitOrientation()): MediaTrackConstraints {
  const idealWidth = portrait ? 2160 : 3840;
  const idealHeight = portrait ? 3840 : 2160;
  return {
    width: { ideal: idealWidth },
    height: { ideal: idealHeight },
    aspectRatio: { ideal: idealWidth / idealHeight },
    facingMode: 'environment',
  };
}

export const streamFactory = async () => {
  console.log('Stream factory called, requesting user media...');
  const createdStream = await navigator.mediaDevices.getUserMedia({
    video: getCameraVideoConstraints(),
    audio: false,
  });
  console.log('User media stream obtained.');
  // Prefer high-resolution over high-framerate
  const videoTrack = createdStream.getVideoTracks()[0];
  if (videoTrack) {
    if ('contentHint' in videoTrack) {
      videoTrack.contentHint = 'detail';
    }
    const label = videoTrack.label || null;
    setActiveCameraLabel(label);
    const handleEnded = () => {
      if (activeCameraLabel === label) {
        setActiveCameraLabel(null);
      }
    };
    if (typeof videoTrack.addEventListener === 'function') {
      videoTrack.addEventListener('ended', handleEnded, { once: true });
    }
  }
  return createdStream;
};

async function findCameraLabelFromDevices(): Promise<string | null> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return null;
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoInputs = devices.filter(d => d.kind === 'videoinput' && d.label);
    if (videoInputs.length === 0) return null;
    const preferred = videoInputs.find(d => /back|rear|environment/i.test(d.label));
    return (preferred ?? videoInputs[0])?.label ?? null;
  } catch {
    return null;
  }
}

export function useCameraName() {
  const [cameraName, setCameraName] = useState<string>(() => activeCameraLabel ?? 'Waiting for camera stream...');

  useEffect(() => {
    let cancelled = false;

    const updateFromDevices = async () => {
      if (activeCameraLabel) {
        setCameraName(activeCameraLabel);
        return;
      }
      const label = await findCameraLabelFromDevices();
      if (!cancelled && label && !activeCameraLabel) {
        setCameraName(label);
      }
    };

    const handleActiveLabel = (label: string | null) => {
      if (!cancelled) {
        if (label) {
          setCameraName(label);
        } else {
          void updateFromDevices();
        }
      }
    };

    cameraLabelListeners.add(handleActiveLabel);
    void updateFromDevices();

    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    mediaDevices?.addEventListener?.('devicechange', updateFromDevices);

    return () => {
      cancelled = true;
      cameraLabelListeners.delete(handleActiveLabel);
      mediaDevices?.removeEventListener?.('devicechange', updateFromDevices);
    };
  }, []);

  return cameraName;
}
