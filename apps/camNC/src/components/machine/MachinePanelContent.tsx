import { getCncApi } from '@/lib/fluidnc/machine';
import { machineSupport } from '@/lib/fluidnc/machine-support';
import { machineView, MachineView } from '@/lib/machine/workflow';
import { useStore } from '@/store/store';
import { Link } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@wbcnc/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@wbcnc/ui/components/dropdown-menu';
import { cn } from '@wbcnc/ui/lib/utils';
import { ChevronDown, ChevronUp, FileCog, HardDrive, MoreHorizontal, Pencil, Plug, SquareTerminal, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfigView } from './ConfigView';
import { ConsolePanel } from './ConsolePanel';
import { PositionLine } from './controls';
import { FileManager } from './FileManager';
import { ConnectionBadge, JobProgressBadge, MachineStateBadge, RealtimeButtons } from './MachineStatusBar';
import { MacroManager } from './macros';
import { RunningView } from './RunningView';
import { RunFooter } from './RunFooter';
import { SetupView } from './SetupView';

type DialogKind = 'files' | 'macros' | 'config' | null;

const kDialogs: Record<Exclude<DialogKind, null>, { title: string; description: string }> = {
  files: { title: 'SD card', description: 'Files on the controller’s SD card.' },
  macros: { title: 'Edit macros', description: 'Macros run line by line and stop at the first error.' },
  config: { title: 'Configuration', description: 'The running FluidNC configuration ($CD), read-only.' },
};

/** The view follows the machine (setup ↔ running); a manual choice holds until the machine changes phase. */
function useMachineView() {
  'use no memo';
  const api = getCncApi();
  const auto = machineView({ state: api.state.value, jobActive: api.jobProgress.value !== null || api.jobStartedAt.value !== null });
  const [manual, setManual] = useState<MachineView | null>(null);
  useEffect(() => setManual(null), [auto]);
  return [manual ?? auto, setManual] as const;
}

/**
 * The machine panel, organised by what you are doing: preparing the machine and the job, then running it.
 * Rarely used tools (console, SD card, macro editing, config) live in the ⋯ menu.
 */
export function MachinePanelContent({
  onClose,
  mobileExpanded,
  onToggleMobileExpand,
  className,
}: {
  onClose?: () => void;
  mobileExpanded?: boolean;
  onToggleMobileExpand?: () => void;
  className?: string;
}) {
  'use no memo';
  const api = getCncApi();
  const machine = useStore(s => s.machine);
  const support = machineSupport();
  const [view, setView] = useMachineView();
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [moreBelow, setMoreBelow] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const connected = api.isConnected.value;

  const updateScrollCue = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setMoreBelow(el.scrollHeight - el.scrollTop - el.clientHeight > 8);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollCue();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateScrollCue);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [updateScrollCue, view, connected]);

  return (
    <div className={cn('flex flex-col h-full min-h-0', className)} data-testid="machine-panel">
      <div className="flex flex-col gap-2 p-3 max-sm:gap-1 max-sm:px-2.5 max-sm:py-1.5 border-b">
        <div className="flex flex-row items-center gap-2">
          <h2 className="font-semibold">Machine</h2>
          <MachineStateBadge />
          <JobProgressBadge />
          <div
            className="flex min-w-0 flex-row items-center gap-1.5 text-xs text-muted-foreground"
            title={api.firmware.value ? `FluidNC ${api.firmware.value.version}` : undefined}>
            {api.state.value !== 'Alarm' && <ConnectionBadge dotWhenConnected />}
            {machine?.host && <span className="truncate">{machine.host}</span>}
          </div>
          <div className="ml-auto flex shrink-0 flex-row items-center">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon" variant="outline" className="size-8 max-sm:size-10" aria-label="More machine tools">
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={!connected} onClick={() => setConsoleOpen(o => !o)}>
                  <SquareTerminal /> {consoleOpen ? 'Hide console' : 'Console'}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!connected} onClick={() => setDialog('files')}>
                  <HardDrive /> SD card files
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setDialog('macros')}>
                  <Pencil /> Edit macros
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!connected} onClick={() => setDialog('config')}>
                  <FileCog /> Configuration ($CD)
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild>
                  <Link to="/setup/fluidnc">
                    <Plug /> Connection settings
                  </Link>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {onToggleMobileExpand && (
              <Button
                size="icon"
                variant="outline"
                className="ml-1 size-10 sm:hidden"
                aria-label={mobileExpanded ? 'Collapse machine panel' : 'Expand machine panel'}
                onClick={onToggleMobileExpand}>
                {mobileExpanded ? <ChevronDown /> : <ChevronUp />}
              </Button>
            )}
            {onClose && (
              <Button
                size="icon"
                variant="outline"
                className="ml-1 size-8 max-sm:size-10"
                aria-label="Close machine panel"
                onClick={onClose}>
                <X />
              </Button>
            )}
          </div>
        </div>
        {connected && (
          <div className="flex flex-row flex-wrap min-[375px]:max-sm:flex-nowrap items-center justify-between gap-1.5 sm:gap-2">
            {/* Labelled: Reset must be easy to find. */}
            <RealtimeButtons />
            <div className="flex flex-row shrink-0 rounded-md border border-border/70 bg-muted/60 p-0.5 text-xs" role="tablist">
              {(['setup', 'running'] as const).map(v => (
                <button
                  key={v}
                  role="tab"
                  aria-selected={view === v}
                  className={cn(
                    'min-h-7 max-sm:min-h-10 rounded px-2.5 max-sm:px-1.5 py-1 font-medium transition-colors',
                    view === v ? 'bg-primary text-primary-foreground shadow-xs' : 'text-foreground/80 hover:text-foreground'
                  )}
                  onClick={() => setView(v)}>
                  {v === 'setup' ? 'Setup' : 'Running'}
                </button>
              ))}
            </div>
          </div>
        )}
        {connected && view === 'setup' && <PositionLine />}
      </div>

      <div className="relative flex-1 min-h-0 flex flex-col">
        <div ref={scrollRef} onScroll={updateScrollCue} className="flex-1 min-h-0 overflow-y-auto p-2.5 pb-2 sm:p-3 sm:pb-4 scroll-pb-2">
          {!support.supported && <p className="text-sm text-muted-foreground mb-4">{support.reason}</p>}
          {support.supported && !machine?.host && (
            <p className="text-sm mb-4">
              No machine connected.{' '}
              <Button asChild variant="link" className="p-0 h-auto">
                <Link to="/setup/fluidnc">Connect one</Link>
              </Button>
            </p>
          )}
          {view === 'running' && connected ? (
            <RunningView onShowConsole={() => setConsoleOpen(true)} />
          ) : (
            <SetupView dockedFooter onEditMacros={() => setDialog('macros')} onShowConsole={() => setConsoleOpen(true)} />
          )}
        </div>
        {moreBelow && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-3 max-sm:hidden bg-gradient-to-t from-background/95 to-transparent"
          />
        )}
      </div>

      {moreBelow && (
        <button
          type="button"
          onClick={() => scrollRef.current?.scrollBy({ top: 180, behavior: 'smooth' })}
          className="flex w-full shrink-0 items-center justify-center border-t border-border/50 bg-muted/30 py-1 max-sm:min-h-10 hover:bg-muted/60">
          <span className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background px-3 py-0.5 text-[11px] font-medium text-foreground/85 shadow-2xs">
            <ChevronDown className="size-3" /> Scroll for jog &amp; tools
          </span>
        </button>
      )}

      {connected && view !== 'running' && <RunFooter docked />}

      {consoleOpen && (
        <div className="border-t p-2 flex flex-col gap-1">
          <div className="flex flex-row items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Console</span>
            <Button size="icon" variant="ghost" className="size-6" aria-label="Close console" onClick={() => setConsoleOpen(false)}>
              <X className="size-3.5" />
            </Button>
          </div>
          <ConsolePanel />
        </div>
      )}

      <Dialog open={dialog !== null} onOpenChange={open => !open && setDialog(null)}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          {dialog && (
            <>
              <DialogHeader>
                <DialogTitle>{kDialogs[dialog].title}</DialogTitle>
                <DialogDescription>{kDialogs[dialog].description}</DialogDescription>
              </DialogHeader>
              {dialog === 'files' && <FileManager />}
              {dialog === 'macros' && <MacroManager />}
              {dialog === 'config' && <ConfigView />}
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
