import { createFileRoute, redirect } from '@tanstack/react-router';
import { PageHeader } from '@/components/page-header';
import { SampleProjectCard } from '@/cam/samples/SampleProjectCard';
import { isDemoMode, isLocalPreviewDemo } from '@/lib/demo/demo-mode';
import { isDemoChoiceUrl } from '@/lib/demo/demo-context';
import { Button } from '@wbcnc/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@wbcnc/ui/components/card';

/** The demo's entry point. Demo mode itself is switched on in lib/demo/demo-mode.ts, before the app starts. */
export const Route = createFileRoute('/demo')({
  beforeLoad: ({ location }) => {
    const localChoice = isLocalPreviewDemo() && isDemoChoiceUrl(new URL(location.href, globalThis.location.origin));
    if (isDemoMode() && !localChoice) throw redirect({ to: '/visualize/2DView', search: { view: 'top' }, replace: true });
  },
  component: DemoEntry,
});

function DemoEntry() {
  return (
    <div className="flex h-app w-full flex-col bg-surface">
      <PageHeader title="Explore camNC" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-2xl flex-col gap-6 p-6 pb-10">
          <div>
            <h1 className="text-2xl font-medium text-on-surface">Try camNC without a machine</h1>
            <p className="mt-2 text-on-surface-variant">Start with a saved CAM project, or explore a simulated controller.</p>
          </div>
          <SampleProjectCard />
          <Card className="rounded-[20px] border-outline-variant/60 bg-surface-container-low">
            <CardHeader>
              <CardTitle>Explore a demo machine</CardTitle>
              <CardDescription>
                Jog, home, probe and run G-code with a simulated FluidNC. The camera is a recorded example, not a live feed. Demo changes
                are discarded.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-2">
              <Button asChild variant="outline">
                <a href="/demo?machine=1&camera=on">Explore demo machine</a>
              </Button>
              <Button asChild variant="ghost">
                <a href="/demo?camera=off">Without a camera</a>
              </Button>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
