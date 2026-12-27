import { detectMarkersInStillFrame } from '@/store/store-p3p';
import { Button } from '@wbcnc/ui/components/button';
import { LoadingSpinner } from '@wbcnc/ui/components/loading-spinner';
import { toast } from '@wbcnc/ui/components/sonner';
import { ScanQrCode } from 'lucide-react';
import { useState } from 'react';
import { IMarker } from './detect-aruco';

const kNumFrames = 5;
export function DetectArucosButton({
  onMarkersDetected,
  disabled = false,
}: {
  onMarkersDetected: (markers: IMarker[]) => void;
  disabled?: boolean;
}) {
  const [isDetecting, setIsDetecting] = useState(false);
  const handleClick = async () => {
    if (disabled || isDetecting) return;
    setIsDetecting(true);
    try {
      const markers = await detectMarkersInStillFrame(kNumFrames);
      onMarkersDetected(markers);
    } catch (err) {
      toast.error('Could not detect ArUco markers', {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsDetecting(false);
    }
  };

  return (
    <Button onClick={handleClick} disabled={disabled || isDetecting}>
      {isDetecting ? <LoadingSpinner /> : <ScanQrCode />} Detect Arucos
    </Button>
  );
}
