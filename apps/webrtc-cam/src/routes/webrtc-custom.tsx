import { createFileRoute } from '@tanstack/react-router';
import { zodValidator } from '@tanstack/zod-adapter';
import { useSignalCameraServer } from '@wbcnc/go2webrtc/signal-client';
import { z } from 'zod';
import { PortraitOrientation } from '../portrait-orientation';
import { ServerCard } from '../server-card';
import { streamFactory } from '../utils';

const searchSchema = z.object({
  accessToken: z.string().min(10).catch(''),
});

export const Route = createFileRoute('/webrtc-custom')({
  component: RouteComponent,
  validateSearch: zodValidator(searchSchema),
});

function RtcServer({ accessToken }: { accessToken: string }) {
  const { serverState } = useSignalCameraServer({
    accessToken,
    streamFactory,
  });

  return <ServerCard status={serverState} />;
}

export function RtcCameraStreamer({ accessToken }: { accessToken: string }) {
  return (
    <div>
      <PortraitOrientation />
      <RtcServer accessToken={accessToken} />
    </div>
  );
}

function RouteComponent() {
  const { accessToken } = Route.useSearch();
  if (!accessToken) {
    return <div>No accessToken search param</div>;
  }
  return <RtcCameraStreamer accessToken={accessToken} />;
}
