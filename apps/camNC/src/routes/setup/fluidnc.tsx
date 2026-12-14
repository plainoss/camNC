import { MachineConnectionForm } from '@/components/machine/MachineConnectionForm';
import { ProbeSettings, SpindleSetting } from '@/components/machine/controls';
import { PageHeader } from '@/components/page-header';
import { SetupFooter, SetupHubNav } from '@/setup/SetupHubNav';
import { ICamSource, isCameraReady, useCamSource, useMachineBoundsOrNull } from '@/store/store';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@wbcnc/ui/components/card';
import { ArrowLeft } from 'lucide-react';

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
  const navigate = useNavigate();
  const next = nextStep(useCamSource(), !!useMachineBoundsOrNull());
  return (
    <div className="w-full h-full">
      <PageHeader title="Connection" />
      <SetupHubNav active="connection" />
      <div className="flex justify-center px-3 sm:px-1 py-2.5 flex-row">
        <div className="flex w-full min-w-0 max-w-xl flex-1 flex-col gap-2.5">
          <Card className="w-full gap-3 py-4">
            <CardHeader>
              <CardTitle>Connect to FluidNC</CardTitle>
              <CardDescription>
                camNC talks to your FluidNC controller (3.9.9 or 4.1.x) directly over your local network, for jogging, zeroing and running
                jobs. This is optional, you can also continue without a machine connection.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <MachineConnectionForm />
            </CardContent>
          </Card>
          <Card className="w-full gap-3 py-4">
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
          <Card className="w-full gap-3 py-4">
            <CardHeader>
              <CardTitle>Z Probe</CardTitle>
              <CardDescription>
                Measure your touch plate thickness once. Used by Probe Z (G38.2) to set Z zero on the spoilboard (CAM jobs) or stock surface
                (direct G-code).
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ProbeSettings />
            </CardContent>
          </Card>
          <SetupFooter className="md:pt-1 md:pb-4">
            <Button variant="outline" asChild>
              <Link to="/cam">
                <ArrowLeft className="size-4" aria-hidden />
                Back to Projects
              </Link>
            </Button>
            {/* Connecting a machine should not walk through steps that are already done. */}
            <Button onClick={() => navigate({ to: next })}>{next === '/visualize/2DView' ? 'Continue to top view' : 'Continue'}</Button>
          </SetupFooter>
        </div>
      </div>
    </div>
  );
}
