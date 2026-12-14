import { PageHeader } from '@/components/page-header';
import { SetupFooter, SetupHubNav } from '@/setup/SetupHubNav';
import { isCameraReady, useStore } from '@/store/store';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@wbcnc/ui/components/card';
import { ArrowLeft } from 'lucide-react';
import { useRef } from 'react';
import { MachineBoundsForm } from '../../setup/MachineBoundsForm';

export const Route = createFileRoute('/setup/machine-bounds')({
  // The bounds belong to the machine, so they can be set up without a camera.
  component: RouteComponent,
});

function RouteComponent() {
  const navigate = useNavigate();
  const saveAndRef = useRef<((next: () => void) => void) | null>(null);
  // A camera that is being set up continues with its markers, otherwise the bed is ready to use.
  const cameraInSetup = useStore(s => {
    const cam = s.activeCamId ? s.camSources[s.activeCamId] : null;
    return !!cam?.calibration && !isCameraReady(cam);
  });
  return (
    <div className="w-full h-full">
      <PageHeader title="Machine Bounds" />
      <SetupHubNav active="bounds" />
      <div className="flex justify-center px-3 sm:px-1 py-3 flex-row">
        <div className="flex w-full min-w-0 max-w-xl flex-1 flex-col gap-3">
          <Card className="w-full">
            <CardHeader>
              <CardTitle>Machine Bounds</CardTitle>
            </CardHeader>
            <CardContent>
              <MachineBoundsForm
                onSaveRef={saveAndRef}
                onConfirmed={() => {
                  navigate({ to: cameraInSetup ? '/setup/marker-positions' : '/visualize/2DView' });
                }}
              />
            </CardContent>
          </Card>
          <SetupFooter>
            <Button variant="outline" asChild>
              <Link to="/setup/fluidnc">
                <ArrowLeft className="size-4" aria-hidden />
                Back to Connection
              </Link>
            </Button>
            {!cameraInSetup && (
              <Button variant="outline" onClick={() => saveAndRef.current?.(() => navigate({ to: '/settings/bits' }))}>
                Continue to Bits &amp; Feeds
              </Button>
            )}
          </SetupFooter>
        </div>
      </div>
    </div>
  );
}
