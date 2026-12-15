import { createFileRoute } from '@tanstack/react-router';
import { zodValidator } from '@tanstack/zod-adapter';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@wbcnc/ui/components/card';
import { z } from 'zod';
import { RtcCameraStreamer } from './webrtc-custom';

const searchSchema = z.object({
  accessToken: z.string().min(10).optional().catch(undefined),
});

export const Route = createFileRoute('/')({
  component: IndexRouteComponent,
  validateSearch: zodValidator(searchSchema),
});

export function IndexLanding() {
  return (
    <Card className="w-full max-w-md mx-auto mt-10">
      <CardHeader>
        <CardTitle className="text-2xl font-bold text-center">CamNC WebRTC Camera</CardTitle>
        <CardDescription className="text-center">Turn your phone into a wireless camera source for camNC.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm text-muted-foreground">
        <p>Open camNC, select Phone via WebRTC in Video Source Selection, and scan the QR code to start streaming.</p>
        <p>If you already have an access token, open this page with ?accessToken=... in the URL.</p>
      </CardContent>
    </Card>
  );
}

export function IndexRouteComponent() {
  const { accessToken } = Route.useSearch();
  if (!accessToken) {
    return <IndexLanding />;
  }
  return <RtcCameraStreamer accessToken={accessToken} />;
}
