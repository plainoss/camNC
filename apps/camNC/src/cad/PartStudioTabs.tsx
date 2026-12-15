import { isBlankDesign } from '@/cad/studioParts';
import { isStudioDirty } from '@/cam/cadDesign';
import type { PartStudioV1 } from '@/cam/jobDb';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@wbcnc/ui/components/alert-dialog';
import { Button } from '@wbcnc/ui/components/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { cn } from '@wbcnc/ui/lib/utils';
import { MoreHorizontal, Plus, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

export interface PartStudioTabsProps {
  studios: readonly PartStudioV1[];
  activeStudioId: string;
  disabled?: boolean;
  onSelect: (studioId: string) => void;
  onAdd: () => void;
  onImportFile: (file: File) => void;
  onRename: (studioId: string, name: string) => void;
  onDuplicate: (studioId: string) => void;
  onDelete: (studioId: string) => void;
}

function hasVisibleChanges(studio: PartStudioV1): boolean {
  return studio.accepted ? isStudioDirty(studio) : !isBlankDesign(studio.draft);
}

/** Accessible Part Studio tab strip below the project bar: switch, add, import, rename, duplicate, or delete tabs. */
export function PartStudioTabs({
  studios,
  activeStudioId,
  disabled,
  onSelect,
  onAdd,
  onImportFile,
  onRename,
  onDuplicate,
  onDelete,
}: PartStudioTabsProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [pendingDelete, setPendingDelete] = useState<PartStudioV1 | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const skipCloseFocusRef = useRef(false);
  const restoreFocusIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (editingId !== null || !restoreFocusIdRef.current) return;
    const id = restoreFocusIdRef.current;
    restoreFocusIdRef.current = null;
    tabRefs.current.get(id)?.focus();
  }, [editingId]);

  const beginRename = (studio: PartStudioV1) => {
    if (disabled) return;
    setEditingId(studio.id);
    setEditingText(studio.name);
  };

  const commitRename = (studio: PartStudioV1) => {
    const next = editingText.trim();
    setEditingId(null);
    if (!next || next === studio.name) return;
    onRename(studio.id, next);
  };

  const moveFocus = (fromIndex: number, delta: number) => {
    const nextIndex = (fromIndex + delta + studios.length) % studios.length;
    const next = studios[nextIndex];
    if (!next) return;
    const target = tabRefs.current.get(next.id);
    target?.focus();
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (!disabled) onSelect(next.id);
  };

  const requestDelete = (studio: PartStudioV1) => {
    if (disabled || studios.length <= 1) return;
    if (studio.accepted) {
      setPendingDelete(studio);
    } else {
      onDelete(studio.id);
    }
  };

  const activeStudio = studios.find(studio => studio.id === activeStudioId) ?? studios[0]!;

  return (
    <>
      <div
        data-slot="part-studio-tabs-bar"
        className="flex h-10 shrink-0 items-center gap-1 border-b border-outline-variant/60 bg-surface-container-low px-3 text-on-surface">
        <div
          role="tablist"
          aria-label="Part Studios"
          className="flex h-full min-w-0 items-stretch overflow-x-auto [&::-webkit-scrollbar]:h-1">
          {studios.map((studio, index) => {
            const active = studio.id === activeStudioId;
            const dirty = hasVisibleChanges(studio);
            const editing = editingId === studio.id;
            return editing ? (
              <input
                key={studio.id}
                aria-label={`Rename ${studio.name}`}
                className="my-auto mx-1.5 h-7 w-36 shrink-0 rounded-[8px] border border-primary bg-surface-container-lowest px-2 text-xs text-on-surface outline-none focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-primary dark:bg-surface-container-highest"
                autoFocus
                value={editingText}
                onFocus={event => event.currentTarget.select()}
                onChange={event => setEditingText(event.target.value)}
                onBlur={() => commitRename(studio)}
                onKeyDown={event => {
                  event.stopPropagation();
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    restoreFocusIdRef.current = studio.id;
                    commitRename(studio);
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    restoreFocusIdRef.current = studio.id;
                    setEditingId(null);
                  }
                }}
              />
            ) : (
              <button
                key={studio.id}
                ref={el => {
                  tabRefs.current.set(studio.id, el);
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                disabled={disabled}
                onClick={() => {
                  if (!active) onSelect(studio.id);
                }}
                onDoubleClick={() => beginRename(studio)}
                onKeyDown={event => {
                  if (event.key === 'ArrowRight') {
                    event.preventDefault();
                    moveFocus(index, 1);
                  } else if (event.key === 'ArrowLeft') {
                    event.preventDefault();
                    moveFocus(index, -1);
                  } else if (event.key === 'F2') {
                    event.preventDefault();
                    beginRename(studio);
                  }
                }}
                className={cn(
                  'relative flex h-full shrink-0 items-center gap-1.5 px-3.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary disabled:pointer-events-none disabled:opacity-38',
                  active
                    ? 'text-primary hover:bg-primary/8 focus-visible:bg-primary/10 active:bg-primary/12'
                    : 'text-on-surface-variant hover:bg-on-surface/8 hover:text-on-surface focus-visible:bg-on-surface/10 active:bg-on-surface/12'
                )}>
                <span>{studio.name}</span>
                {dirty && (
                  <span
                    data-slot="tab-dirty-dot"
                    className="size-1.5 shrink-0 rounded-full bg-tertiary"
                    title="Unaccepted changes"
                    aria-label="Unaccepted changes"
                  />
                )}
                {active && <span aria-hidden data-slot="tab-indicator" className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />}
              </button>
            );
          })}
        </div>

        <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-outline-variant/60" />

        <div className="flex shrink-0 items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                disabled={disabled}
                aria-label={`Actions for ${activeStudio.name}`}
                title={`Actions for ${activeStudio.name}`}
                className="size-7 text-on-surface-variant hover:text-on-surface">
                <MoreHorizontal className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              onCloseAutoFocus={event => {
                if (skipCloseFocusRef.current) {
                  event.preventDefault();
                  skipCloseFocusRef.current = false;
                }
              }}>
              <DropdownMenuItem
                onSelect={() => {
                  skipCloseFocusRef.current = true;
                  beginRename(activeStudio);
                }}>
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onDuplicate(activeStudio.id)}>Duplicate</DropdownMenuItem>
              <DropdownMenuItem disabled={studios.length <= 1} variant="destructive" onSelect={() => requestDelete(activeStudio)}>
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1 px-2 has-[>svg]:px-2 text-xs text-on-surface-variant hover:text-on-surface"
            disabled={disabled}
            aria-label="New Part Studio"
            title="New Part Studio"
            onClick={onAdd}>
            <Plus className="size-3.5" />
            <span>New Part Studio</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1 px-2 has-[>svg]:px-2 text-xs text-on-surface-variant hover:text-on-surface"
            disabled={disabled}
            aria-label="Import .json as tab"
            title="Import a .json design or project as Part Studio tab(s)"
            onClick={() => fileInputRef.current?.click()}>
            <Upload className="size-3.5" />
            <span>Import tab</span>
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            aria-label="Import Part Studio file"
            className="hidden"
            onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) onImportFile(file);
            }}
          />
        </div>
      </div>

      <AlertDialog open={!!pendingDelete} onOpenChange={open => !open && setPendingDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {pendingDelete?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Accepted parts from this Part Studio will be removed from the project&apos;s boards.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = pendingDelete;
                setPendingDelete(null);
                if (target) onDelete(target.id);
              }}>
              Delete Part Studio
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
