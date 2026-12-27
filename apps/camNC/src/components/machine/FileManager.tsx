import { isManufacturingLocked } from '@/cam/machine/camMachine';
import { useMachineLockReason, useMachineSetupLocked } from '@/cam/machine/useMachineBusy';
import { getCncApi } from '@/lib/fluidnc/machine';
import { errorText } from '@/lib/machine/jobs';
import { useStore } from '@/store/store';
import { auditGcodeSafety } from '@/visualize/toolpathAudit';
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
import type { SdFile } from '@wbcnc/fluidnc';
import { FileUp, Play, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';

function formatSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export function FileManager() {
  'use no memo';
  const api = getCncApi();
  const connected = api.isConnected.value;
  const idle = api.state.value === 'Idle';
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

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-row gap-2">
        <Button size="sm" variant="outline" disabled={!connected || busy} onClick={refresh}>
          <RefreshCw /> Refresh
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!connected || !idle || busy}
          title={!connected ? 'Connect to machine first' : !idle ? 'Machine must be idle' : 'Upload G-code file to SD card'}
          onClick={uploadLocalFile}>
          <FileUp /> Upload file…
        </Button>
      </div>
      <ul className="flex flex-col divide-y text-sm" data-testid="sd-files">
        {files?.length === 0 && <li className="text-muted-foreground py-2">SD card is empty</li>}
        {files?.map(file => (
          <li key={file.name} className="flex flex-row items-center gap-2 py-1">
            <span className="flex-1 truncate" title={file.name}>
              {file.name}
            </span>
            {!file.isDirectory && <span className="text-xs text-muted-foreground tabular-nums">{formatSize(file.size)}</span>}
            {!file.isDirectory && (
              <>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={`Run ${file.name}`}
                  title={setupLocked ? (lockReason ?? 'Machine setup is locked') : !idle ? 'Machine must be idle' : 'Run'}
                  disabled={!idle || setupLocked}
                  onClick={() => setToRun(file.name)}>
                  <Play />
                </Button>
                <Button size="icon" variant="ghost" title="Delete" disabled={!idle || busy} onClick={() => setToDelete(file.name)}>
                  <Trash2 />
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
            <AlertDialogDescription>Starts {toRun} from the SD card on the machine.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const name = toRun;
                setToRun(null);
                if (!idle || setupLocked || api.state.value !== 'Idle' || isManufacturingLocked()) return;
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
                if (!idle || api.state.value !== 'Idle' || !name) return;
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
