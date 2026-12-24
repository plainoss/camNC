import { buildConnectionUrl, WebcamConnectionParams } from '@wbcnc/go2webrtc/url-helpers';
import { VideoDimensions } from '@wbcnc/go2webrtc/video-source';
import { Alert, AlertDescription } from '@wbcnc/ui/components/alert';
import { Button } from '@wbcnc/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@wbcnc/ui/components/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@wbcnc/ui/components/select';
import { useEffect, useRef, useState } from 'react';
import { VideoPreview, VideoPreviewRef } from './VideoPreview';

function webcamErrorMessage(err: unknown): string {
  const name = err instanceof Error || (typeof err === 'object' && err !== null) ? (err as { name?: string }).name : undefined;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Camera permission was denied. Allow camera access in your browser settings and try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No webcam was found. Connect a camera and try again.';
  }
  return 'Could not access webcams. Check that your camera is connected and permissions are granted.';
}

export function WebcamTab({
  defaults,
  onSubmit,
}: {
  defaults: WebcamConnectionParams;
  onSubmit: (params: WebcamConnectionParams, maxResolution: VideoDimensions, name?: string) => void;
}) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState(defaults.deviceId);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const videoPreviewRef = useRef<VideoPreviewRef>(null);

  // Get initial list of devices once on mount
  useEffect(() => {
    let cancelled = false;
    async function getDevices() {
      if (!navigator.mediaDevices?.getUserMedia) {
        if (!cancelled) {
          setDeviceError('Camera access is not available in this browser.');
          setLoading(false);
        }
        return;
      }
      try {
        // Temporarily request permission to ensure all devices are listed, then stop the stream immediately
        const tempStream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: defaults.idealWidth }, height: { ideal: defaults.idealHeight } },
          audio: false,
        });
        tempStream.getTracks().forEach(track => track.stop()); // Stop the temporary stream
        const allDevices = await navigator.mediaDevices.enumerateDevices();
        const videoDevices = allDevices.filter(device => device.kind === 'videoinput');
        if (!cancelled) {
          setDevices(videoDevices);
          setDeviceError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setDeviceError(webcamErrorMessage(err));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void getDevices();
    return () => {
      cancelled = true;
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Automatically pick first device if none selected
  useEffect(() => {
    if (devices.length > 0 && !selectedDeviceId) {
      setSelectedDeviceId(devices[0].deviceId);
    }
  }, [devices, selectedDeviceId]);

  function getParams() {
    return {
      type: 'webcam',
      deviceId: selectedDeviceId,
      ...(defaults.idealWidth && defaults.idealHeight ? { idealWidth: defaults.idealWidth, idealHeight: defaults.idealHeight } : {}),
    } as const;
  }

  function handleConnect() {
    const label = devices.find(device => device.deviceId === selectedDeviceId)?.label;
    onSubmit(getParams(), videoPreviewRef.current!.getMaxResolution(), label || undefined);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Webcam</CardTitle>
        <CardDescription>Select an available webcam connected to your computer.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {deviceError ? (
          <Alert variant="destructive">
            <AlertDescription>{deviceError}</AlertDescription>
          </Alert>
        ) : devices.length > 0 ? (
          <Select value={selectedDeviceId} onValueChange={setSelectedDeviceId}>
            <SelectTrigger className="w-full min-w-0">
              <SelectValue placeholder="Select a webcam" />
            </SelectTrigger>
            <SelectContent>
              {devices.map(device => (
                <SelectItem key={device.deviceId} value={device.deviceId}>
                  {device.label || `Camera ${devices.indexOf(device) + 1}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <div className="text-sm text-muted-foreground">
            {loading ? 'Checking available webcams…' : 'No webcams found. Connect a camera and try again.'}
          </div>
        )}
        {selectedDeviceId && <VideoPreview connectionUrl={buildConnectionUrl(getParams())} ref={videoPreviewRef} />}
        <Button disabled={!selectedDeviceId} onClick={handleConnect}>
          Connect
        </Button>
      </CardContent>
    </Card>
  );
}
