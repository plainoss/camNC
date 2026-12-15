import { useEffect, useRef, useState } from 'react';
import { useCalibrationStore } from '../store/calibrationStore';

export function RecentCapturePreview() {
  const { capturedFrames, setShowGallery } = useCalibrationStore();
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const prevFrameCount = useRef(capturedFrames.length);
  const isInitialMount = useRef(true);
  const [showShutter, setShowShutter] = useState(false);
  const [isFlyingIn, setIsFlyingIn] = useState(false);

  const mostRecentFrame = capturedFrames.length > 0 ? capturedFrames[capturedFrames.length - 1] : null;

  // Generate Object URL from Blob
  useEffect(() => {
    let currentUrl: string | null = null;
    if (mostRecentFrame?.imageBlob) {
      currentUrl = URL.createObjectURL(mostRecentFrame.imageBlob);
      setImageUrl(currentUrl);
    }

    // Cleanup Object URL when component unmounts or blob changes
    return () => {
      if (currentUrl) {
        URL.revokeObjectURL(currentUrl);
        setImageUrl(null); // Clear URL state
      }
    };
  }, [mostRecentFrame?.imageBlob]); // Depend only on the blob

  useEffect(() => {
    // Skip animation on initial mount
    if (isInitialMount.current) {
      isInitialMount.current = false;
      prevFrameCount.current = capturedFrames.length;
      return;
    }

    let shutterTimer: ReturnType<typeof setTimeout> | undefined;
    let raf1 = 0;
    let raf2 = 0;

    // Trigger animation and shutter effect when a new frame is added
    if (capturedFrames.length > prevFrameCount.current) {
      setIsFlyingIn(true);
      setShowShutter(true);

      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          setIsFlyingIn(false);
        });
      });

      // Hide shutter after brief flash
      shutterTimer = setTimeout(() => {
        setShowShutter(false);
      }, 150);
    }
    prevFrameCount.current = capturedFrames.length; // Update previous count

    return () => {
      if (shutterTimer !== undefined) clearTimeout(shutterTimer);
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [capturedFrames.length]);

  const shutterOverlay = (
    <div
      aria-hidden="true"
      className={`fixed inset-0 bg-white z-[9999] pointer-events-none transition-opacity duration-150 ${
        showShutter ? 'opacity-100' : 'opacity-0'
      }`}
    />
  );

  if (!mostRecentFrame || !imageUrl) {
    return shutterOverlay;
  }

  return (
    <>
      {shutterOverlay}

      {/* Recent capture preview */}
      <div
        key={mostRecentFrame.timestamp}
        className={`recent-capture absolute bottom-[30px] left-[30px] w-[80px] h-[60px] rounded-[8px] overflow-hidden cursor-pointer shadow-lg z-10 transition-[opacity,transform] duration-300 ease-out hover:scale-105 ${
          isFlyingIn ? 'opacity-0 translate-x-[40vw] -translate-y-[40vh] scale-10' : 'opacity-100 translate-x-0 translate-y-0 scale-100'
        }`}
        onClick={() => setShowGallery(true)}>
        <img src={imageUrl} alt="Recent capture" className="recent-capture-image w-full h-full object-cover" />
        {capturedFrames.length > 0 && (
          <div className="recent-capture-count absolute top-[5px] right-[5px] bg-red-600 text-white text-[12px] w-[20px] h-[20px] rounded-full flex items-center justify-center">
            {capturedFrames.length}
          </div>
        )}
      </div>
    </>
  );
}
