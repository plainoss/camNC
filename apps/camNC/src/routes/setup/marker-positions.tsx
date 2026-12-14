import { AddCameraSteps } from '@/components/AddCameraSteps';
import { EnsureHasCamSource } from '@/components/EnsureHasCamSource';
import { EnsureHasMachineBounds } from '@/components/EnsureHasMachineBounds';
import { PageHeader } from '@/components/page-header';
import { SetupHubNav } from '@/setup/SetupHubNav';
import { hasSetup } from '@/store/cam-import';
import { useStore } from '@/store/store';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { Card, CardContent, CardHeader, CardTitle } from '@wbcnc/ui/components/card';
import { MarkerPositionsForm } from '../../setup/MarkerPositionsForm';

export const Route = createFileRoute('/setup/marker-positions')({
  component: () => (
    <EnsureHasCamSource to="/setup/camera-calibration" predicate={s => !!s.calibration}>
      <EnsureHasMachineBounds to="/setup/machine-bounds">
        <RouteComponent />
      </EnsureHasMachineBounds>
    </EnsureHasCamSource>
  ),
});

function RouteComponent() {
  const navigate = useNavigate();
  const showReuse = useStore(s => Object.values(s.camSources).filter(hasSetup).length > 1);
  return (
    <div className="w-full h-full">
      <PageHeader title="Marker Positions" />
      <SetupHubNav active="camera" />
      <div className="flex justify-center px-3 sm:px-1 py-3 flex-row">
        <div className="flex w-full min-w-0 max-w-xl flex-col gap-3">
          <AddCameraSteps current="markers" showReuse={showReuse} />
          <Card className="w-full">
            <CardHeader>
              <CardTitle>Marker Positions</CardTitle>
            </CardHeader>
            <CardContent>
              <MarkerPositionsForm
                onBack={() => navigate({ to: '/setup/cameras' })}
                onConfirmed={() => navigate({ to: '/setup/point-selection' })}
              />
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
