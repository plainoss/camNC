import type { ReactNode, Ref } from 'react';
import { Button } from '@wbcnc/ui/components/button';
import { LoadingSpinner } from '@wbcnc/ui/components/loading-spinner';
import { cn } from '@wbcnc/ui/lib/utils';
import { Image, Layers, SlidersHorizontal, Sparkles, Type, X } from 'lucide-react';

/** The Carve step shows one side panel at a time, opened from the board's toolbar; the board has the room otherwise. */
export type CarvePanel = 'items' | 'settings' | 'assistant';

const kTool =
  'group relative flex size-9 items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-on-surface/8 hover:text-on-surface aria-pressed:bg-secondary-container aria-pressed:text-on-secondary-container md:size-10';

function Tool({
  label,
  pressed,
  busy,
  className,
  onClick,
  children,
}: {
  label: string;
  pressed?: boolean;
  busy?: boolean;
  className?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      aria-busy={busy}
      title={label}
      className={cn(kTool, className)}
      onClick={onClick}>
      {children}
    </button>
  );
}

/** Adds lettering, a file or AI artwork, and opens the Items or Board and bit panel. */
export function CarveToolbar({
  toolbarRef,
  panel,
  choosing,
  onText,
  onFile,
  onPanel,
}: {
  toolbarRef?: Ref<HTMLDivElement>;
  panel: CarvePanel | null;
  choosing: boolean;
  onText: () => void;
  onFile: () => void;
  onPanel: (panel: CarvePanel) => void;
}) {
  return (
    <div
      ref={toolbarRef}
      role="group"
      aria-label="Carve tools"
      className="absolute top-3 left-3 z-10 flex items-center gap-0.5 rounded-[16px] border border-outline-variant/60 bg-surface-container-low/95 p-1 shadow-elevation-2 backdrop-blur-md md:top-1/2 md:grid md:-translate-y-1/2 md:gap-1 md:p-1.5">
      <Tool label="Lettering" onClick={onText}>
        <Type className="size-[19px]" />
      </Tool>
      <Tool label="Open SVG" busy={choosing} onClick={onFile}>
        {choosing ? <LoadingSpinner className="size-4" aria-label="Opening file chooser" /> : <Image className="size-[19px]" />}
      </Tool>
      <Tool label="AI artwork" pressed={panel === 'assistant'} className="text-primary" onClick={() => onPanel('assistant')}>
        <Sparkles className="size-[19px]" />
      </Tool>
      <div role="separator" className="mx-0.5 h-5 w-px bg-outline-variant/60 md:mx-1 md:my-0.5 md:h-px md:w-auto" />
      <Tool label="Items" pressed={panel === 'items'} onClick={() => onPanel('items')}>
        <Layers className="size-[19px]" />
      </Tool>
      <Tool label="Board and bit" pressed={panel === 'settings'} onClick={() => onPanel('settings')}>
        <SlidersHorizontal className="size-[19px]" />
      </Tool>
    </div>
  );
}

/** An empty board offers the three ways to start, where the artwork will go. */
export function CarveEmptyStart({ onText, onFile, onAssistant }: { onText: () => void; onFile: () => void; onAssistant: () => void }) {
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
      <div
        role="group"
        aria-label="Start your carving"
        className="pointer-events-auto grid justify-items-center gap-3 rounded-[20px] border border-outline-variant/50 bg-surface-container-low p-5 shadow-elevation-2">
        <p className="text-sm font-medium text-on-surface-variant">Start your carving</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="outline" size="sm" onClick={onText}>
            <Type /> Add lettering
          </Button>
          <Button variant="outline" size="sm" onClick={onFile}>
            <Image /> Open an SVG file
          </Button>
          <Button variant="secondary" size="sm" onClick={onAssistant}>
            <Sparkles /> Describe it to AI
          </Button>
        </div>
      </div>
    </div>
  );
}

export function CarvePanelHeader({
  title,
  icon,
  actions,
  onClose,
}: {
  title: string;
  icon?: ReactNode;
  /** Buttons beside Close, such as a panel's settings. */
  actions?: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <h3 className="flex flex-1 items-center gap-1.5 font-medium">
        {icon}
        {title}
      </h3>
      {actions}
      <Button variant="ghost" size="icon" aria-label={`Close ${title}`} onClick={onClose}>
        <X />
      </Button>
    </div>
  );
}
