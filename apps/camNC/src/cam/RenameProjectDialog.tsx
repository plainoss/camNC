import { Button } from '@wbcnc/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@wbcnc/ui/components/dialog';
import { Input } from '@wbcnc/ui/components/input';
import { Label } from '@wbcnc/ui/components/label';
import { useEffect, useState } from 'react';

export function RenameProjectDialog({
  project,
  onOpenChange,
  onRename,
}: {
  project: { id: string; name: string } | null;
  onOpenChange: (open: boolean) => void;
  onRename: (id: string, name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const projectId = project?.id;
  const projectName = project?.name;

  useEffect(() => {
    if (projectId !== undefined && projectName !== undefined) {
      setName(projectName);
      setError(null);
      setPending(false);
    }
  }, [projectId, projectName]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!project || pending) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Enter a project name.');
      return;
    }
    setPending(true);
    setError(null);
    try {
      await onRename(project.id, trimmed);
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not rename project.');
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={!!project} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={e => void submit(e)} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Rename project</DialogTitle>
            <DialogDescription>Choose a clear name for this project in your workspace list.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor="rename-project-input">Project name</Label>
            <Input
              id="rename-project-input"
              value={name}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'rename-project-error' : undefined}
              onChange={e => {
                setName(e.target.value);
                if (error) setError(null);
              }}
              autoFocus
            />
            {error && (
              <p id="rename-project-error" role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? 'Saving…' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
