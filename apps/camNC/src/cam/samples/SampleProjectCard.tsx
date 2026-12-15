import { useEffect, useRef } from 'react';
import { Button } from '@wbcnc/ui/components/button';
import { Card, CardContent } from '@wbcnc/ui/components/card';
import { ArrowRight, Box } from 'lucide-react';
import { useOpenSample } from './useOpenSample';

export function SampleProjectCard({ autoOpen = false }: { autoOpen?: boolean }) {
  const { open, pending, error } = useOpenSample();
  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoOpen && !autoStarted.current) {
      autoStarted.current = true;
      void open();
    }
  }, [autoOpen, open]);
  return (
    <Card className="rounded-[20px]">
      <CardContent className="flex flex-wrap items-center gap-5 p-5">
        <div className="flex size-20 shrink-0 items-center justify-center rounded-[18px] bg-primary-container text-on-primary-container">
          <Box className="size-9" aria-hidden />
        </div>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
          <span className="rounded-full bg-secondary-container px-2.5 py-0.5 text-xs font-medium text-on-secondary-container">
            Start with an example
          </span>
          <h2 className="text-[1.125rem] font-medium text-on-surface">Standing shelf</h2>
          <p className="text-sm leading-relaxed text-on-surface-variant">
            An assembled STEP shelf with multiple parts. Lay them flat, arrange boards and plan the cuts without a machine.
          </p>
          <Button variant="secondary" disabled={pending} onClick={() => void open()}>
            {pending ? 'Opening sample…' : error ? 'Retry sample project' : 'Open sample project'} <ArrowRight aria-hidden />
          </Button>
          <p className="text-xs text-on-surface-variant">Creates an editable copy saved in this browser.</p>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
