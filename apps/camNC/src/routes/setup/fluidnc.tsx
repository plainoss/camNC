import { MachineConnectionForm } from '@/components/machine/MachineConnectionForm';
import { ProbeSettings, SpindleSetting } from '@/components/machine/controls';
import { PageHeader } from '@/components/page-header';
import { getCncApi } from '@/lib/fluidnc/machine';
import { ICamSource, isCameraReady, useCamSource, useMachineBoundsOrNull } from '@/store/store';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@wbcnc/ui/components/card';

export const Route = createFileRoute('/setup/fluidnc')({
  component: RouteComponent,
});

/**
 * The next setup step after connecting: the machine bounds when unknown, the rest of a camera setup in progress
 * (marker positions → camera pose), or straight to the top view, which works without a camera.
 */
function nextStep(camSource: ICamSource | null, hasBounds: boolean) {
  if (!hasBounds) return '/setup/machine-bounds' as const;
  if (camSource?.calibration && !isCameraReady(camSource)) return '/setup/marker-positions' as const;
  return '/visualize/2DView' as const;
}

function RouteComponent() {
  'use no memo';
  const navigate = useNavigate();
  const next = nextStep(useCamSource(), !!useMachineBoundsOrNull());
  const connected = getCncApi().connection.value === 'connected';
  return (
    <div className="w-full h-full">
      <PageHeader title="Machine" />
      <div className="mx-auto flex w-full max-w-xl flex-col gap-4 p-4 pb-24 md:pb-10">
        <Card className="w-full">
          <CardHeader>
            <CardTitle>Connect to FluidNC</CardTitle>
            <CardDescription>
              camNC talks to your FluidNC controller (3.9.9 or 4.1.x) directly over your local network, for jogging, zeroing and running
              jobs. This is optional, you can also continue without a machine connection.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-col gap-4">
              <MachineConnectionForm />
              <div className="flex flex-row gap-2 justify-end">
                {/* Connecting a machine should not walk through steps that are already done. */}
                <Button variant={connected ? 'default' : 'outline'} onClick={() => navigate({ to: next })}>
                  {next === '/visualize/2DView' ? 'Continue to top view' : 'Continue'}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="w-full">
          <CardHeader>
            <CardTitle>Spindle</CardTitle>
            <CardDescription>
              By hand: every pause in a CAM program tells you to switch the router off, and on again before Resume. By the controller: the
              program&apos;s M3 and M5 do it, and the pauses don&apos;t mention it.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <SpindleSetting />
          </CardContent>
        </Card>
        <Card className="w-full">
          <CardHeader>
            <CardTitle>Z Probe</CardTitle>
            <CardDescription>
              Measure your touch plate thickness once. Used by Probe Z (G38.2) to set Z zero on top of the stock.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ProbeSettings />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
