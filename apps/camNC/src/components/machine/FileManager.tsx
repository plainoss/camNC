import { isManufacturingLocked } from '@/cam/machine/camMachine';
import { useMachineLockReason, useMachineSetupLocked } from '@/cam/machine/useMachineBusy';
import { getCncApi } from '@/lib/fluidnc/machine';
import { errorText } from '@/lib/machine/jobs';
import { useStore } from '@/store/store';
import { auditGcodeSafety } from '@/visualize/toolpathAudit';
import type { SdFile } from '@wbcnc/fluidnc';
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
import { toast } from '@wbcnc/ui/components/sonner';
import { FileText, FileUp, Folder, Play, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';

function formatSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function sortSdFiles(files: SdFile[]) {
  return [...files].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
  });
}

export function FileManager() {
  'use no memo';
  const api = getCncApi();
  const connected = api.isConnected.value;
  const idle = api.state.value === 'Idle';
  const unhomed = Boolean(api.homed && !api.homed.value);
  const zNotZeroed = Boolean(api.zZeroedAt && api.zZeroedAt.value === null);
  const setupLocked = useMachineSetupLocked();
  const lockReason = useMachineLockReason();
  const [files, setFiles] = useState<SdFile[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [toRun, setToRun] = useState<string | null>(null);
  const [toDelete, setToDelete] = useState<string | null>(null);

  async function refresh() {
    setBusy(true);
    try {
      setFiles((await api.listFiles()).files);
    } catch (err) {
      toast.error('Could not list SD files', { description: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (connected) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  function uploadLocalFile() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.gcode,.nc,.ngc,.tap,.txt';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      let text: string;
      let warnings: ReturnType<typeof auditGcodeSafety>;
      try {
        text = await file.text();
        warnings = auditGcodeSafety({
          gcode: text,
          stockHeight: useStore.getState().stockHeight ?? 0,
          checkMotionSafety: true,
        });
      } catch (err) {
        toast.error('Could not read file', { description: errorText(err) });
        return;
      }
      const errors = warnings.filter(w => w.severity === 'error');
      if (errors.length > 0) {
        toast.error('Unsafe G-code file — upload blocked', {
          description: errors.map(e => e.message).join('; '),
        });
        return;
      }
      const warns = warnings.filter(w => w.severity === 'warn');
      if (warns.length > 0) {
        const notify = typeof toast.warning === 'function' ? toast.warning : toast.info;
        notify('G-code safety warning', {
          description: warns.map(w => w.message).join('; '),
        });
      }
      if (!api.isConnected.value || api.state.value !== 'Idle') return;
      setBusy(true);
      try {
        const promise = api.uploadGcode(text, file.name);
        toast.promise(promise, {
          loading: `Uploading ${file.name}…`,
          success: 'Uploaded',
          error: err => `Upload failed: ${errorText(err)}`,
        });
        await promise.catch(() => {});
        await refresh();
      } finally {
        setBusy(false);
      }
    };
    input.click();
  }

  const sortedFiles = files ? sortSdFiles(files) : null;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-row gap-2">
        <Button
          size="icon"
          variant="outline"
          className="size-8 max-sm:size-10"
          aria-label="Refresh"
          title="Refresh"
          disabled={!connected || busy}
          onClick={refresh}>
          <RefreshCw aria-hidden="true" />
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="max-sm:h-10"
          disabled={!connected || !idle || busy}
          title={!connected ? 'Connect to machine first' : !idle ? 'Machine must be idle' : 'Upload G-code file to SD card'}
          onClick={uploadLocalFile}>
          <FileUp aria-hidden="true" /> Upload file…
        </Button>
      </div>
      <ul className="flex flex-col divide-y text-sm" data-testid="sd-files">
        {!connected && (
          <li key="__disconnected__" className="text-muted-foreground py-2">
            Connect to the machine to browse SD card files.
          </li>
        )}
        {connected && !busy && sortedFiles?.length === 0 && (
          <li key="__empty__" className="text-muted-foreground py-2">
            No files on SD card.
          </li>
        )}
        {sortedFiles?.map(file => (
          <li key={file.name} className="flex flex-row items-center gap-2 py-1">
            {file.isDirectory ? (
              <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="flex-1 truncate" title={file.name}>
              {file.name}
            </span>
            {!file.isDirectory && <span className="text-xs text-muted-foreground tabular-nums">{formatSize(file.size)}</span>}
            {!file.isDirectory && (
              <>
                <Button
                  size="icon"
                  variant="ghost"
                  className="max-sm:size-10"
                  aria-label={`Run ${file.name}`}
                  title={
                    !connected
                      ? 'Connect to machine first'
                      : setupLocked
                        ? (lockReason ?? 'Machine setup is locked')
                        : !idle
                          ? 'Machine must be idle'
                          : 'Run'
                  }
                  disabled={!connected || !idle || setupLocked}
                  onClick={() => setToRun(file.name)}>
                  <Play aria-hidden="true" />
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  className="max-sm:size-10"
                  title="Delete"
                  disabled={!connected || !idle || busy}
                  onClick={() => setToDelete(file.name)}>
                  <Trash2 aria-hidden="true" />
                </Button>
              </>
            )}
          </li>
        ))}
      </ul>
      <AlertDialog open={toRun !== null} onOpenChange={open => !open && setToRun(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Run {toRun}?</AlertDialogTitle>
            <AlertDialogDescription>
              <span>Only run this if you know the machine is clear and ready to cut {toRun}.</span>
              {(unhomed || zNotZeroed) && (
                <span className="mt-2 block font-medium text-amber-700 dark:text-amber-400">
                  {unhomed && zNotZeroed
                    ? 'Warning: machine is not homed and Z zero has not been set since connecting.'
                    : unhomed
                      ? 'Warning: machine is not homed.'
                      : 'Warning: Z zero has not been set since connecting.'}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const name = toRun;
                setToRun(null);
                if (!connected || !idle || setupLocked || !api.isConnected.value || api.state.value !== 'Idle' || isManufacturingLocked())
                  return;
                if (!name) return;
                void api.runFile(name).catch(err => toast.error(`Could not run ${name}`, { description: errorText(err) }));
              }}>
              Run
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={toDelete !== null} onOpenChange={open => !open && setToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {toDelete}?</AlertDialogTitle>
            <AlertDialogDescription>The file is removed from the SD card.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                const name = toDelete;
                setToDelete(null);
                if (!connected || !idle || !api.isConnected.value || api.state.value !== 'Idle' || !name) return;
                setBusy(true);
                try {
                  await api.deleteFile(name);
                  await refresh();
                } catch (err) {
                  toast.error('Delete failed', { description: errorText(err) });
                } finally {
                  setBusy(false);
                }
              }}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
