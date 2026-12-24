import { PageHeader } from '@/components/page-header';
import { ImportToolLibrary } from '@/cam/plan/ImportToolLibrary';
import { isBallBit, kBuiltInBits } from '@/cam/planSettings';
import { useToolLibrary, type StoredBit } from '@/cam/toolLibrary';
import { createFileRoute } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@wbcnc/ui/components/card';
import { Input } from '@wbcnc/ui/components/input';
import { Label } from '@wbcnc/ui/components/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@wbcnc/ui/components/select';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useId, useState } from 'react';

export const Route = createFileRoute('/settings/bits')({
  component: BitsPage,
});

const when = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** One bit's fields to edit, or a new custom bit's. */
function BitForm({
  bit,
  onSave,
  onCancel,
}: {
  bit?: StoredBit;
  onSave: (b: Pick<StoredBit, 'diameter' | 'flutes' | 'name' | 'shape'>) => void;
  onCancel: () => void;
}) {
  const uid = useId();
  const [d, setD] = useState(bit ? String(bit.diameter) : '');
  const [flutes, setFlutes] = useState(bit?.flutes ? String(bit.flutes) : '2');
  const [name, setName] = useState(bit?.name ?? '');
  const [ball, setBall] = useState(!!bit && isBallBit(bit));
  const [submitted, setSubmitted] = useState(false);
  const dTrimmed = d.trim();
  const diameter = parseFloat(dTrimmed);
  const ok = Number.isFinite(diameter) && diameter > 0 && diameter <= 25;
  const showDiameterError = !ok && (submitted || dTrimmed !== '');
  const diameterId = `${uid}-diameter`;
  const flutesId = `${uid}-flutes`;
  const shapeId = `${uid}-shape`;
  const nameId = `${uid}-name`;
  const errorId = `${uid}-diameter-error`;

  return (
    <form
      className="flex w-full flex-col gap-3 rounded-[12px] border border-outline-variant/50 bg-surface-container p-3"
      aria-label={bit ? `Edit ${bit.name}` : 'New bit'}
      onSubmit={e => {
        e.preventDefault();
        setSubmitted(true);
        if (ok)
          onSave({
            diameter,
            flutes: parseInt(flutes) || undefined,
            name: name.trim() || `${diameter} mm ${ball ? 'ball end' : 'flat'}`,
            // Ball bits finish rounded edges; flat ones cut everything else.
            shape: ball ? 'ball' : undefined,
          });
      }}>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-[104px_76px_112px_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={diameterId} className="text-xs">
            Diameter (mm)
          </Label>
          <Input
            id={diameterId}
            type="number"
            step="any"
            placeholder="0.1–25"
            aria-invalid={showDiameterError ? true : undefined}
            aria-describedby={showDiameterError ? errorId : undefined}
            className="h-8 font-mono"
            value={d}
            onChange={e => setD(e.target.value)}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={flutesId} className="text-xs">
            Flutes
          </Label>
          <Input
            id={flutesId}
            type="number"
            min={1}
            step={1}
            className="h-8 font-mono"
            value={flutes}
            onChange={e => setFlutes(e.target.value)}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={shapeId} className="text-xs">
            Shape
          </Label>
          <Select value={ball ? 'ball' : 'flat'} onValueChange={v => setBall(v === 'ball')}>
            <SelectTrigger id={shapeId} size="sm" className="w-full min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="flat">Flat</SelectItem>
              <SelectItem value="ball">Ball end</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="col-span-2 flex min-w-0 flex-col gap-1 sm:col-span-1">
          <Label htmlFor={nameId} className="text-xs">
            Name
          </Label>
          <Input id={nameId} placeholder="e.g. 6 mm downcut" className="h-8" value={name} onChange={e => setName(e.target.value)} />
        </div>
      </div>
      {showDiameterError && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          Enter a diameter greater than 0 and at most 25 mm.
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button size="sm" type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" type="submit" disabled={!ok && dTrimmed !== ''}>
          Save
        </Button>
      </div>
    </form>
  );
}

/** The bits offered in every CAM job: from imported Fusion libraries and added by hand. */
function BitsPage() {
  const { bits, imports, importLibrary, addCustom, updateBit, removeBit } = useToolLibrary();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const libraries = [...new Set(bits.filter(b => b.source === 'library').map(b => b.library!))];
  const lastImport = (file: string) => imports.filter(i => i.file === file).at(-1);
  const groups: [string, string, StoredBit[]][] = [
    ...libraries.map(file => {
      const last = lastImport(file);
      return [
        file,
        last ? `Imported ${when(last.at)}` : 'Imported earlier',
        bits.filter(b => b.source === 'library' && b.library === file),
      ] as [string, string, StoredBit[]];
    }),
    ['Added by hand', 'Bits that are in no library.', bits.filter(b => b.source === 'custom')],
  ];

  return (
    <div className="h-full w-full">
      <PageHeader title="Bits" />
      <div className="flex flex-row justify-center px-4 py-6 pb-24 md:pb-8">
        <div className="flex min-w-0 max-w-xl flex-1 flex-col gap-5">
          <Card>
            <CardHeader>
              <CardTitle>Your bits</CardTitle>
              <CardDescription>
                Offered in every CAM job, with the built-in bits below. Flat end mills cut the parts; ball end mills finish rounded edges.
                Importing a Fusion library again updates its bits and adds new ones. A job keeps its own copy of its bit, so removing one
                here doesn’t change existing jobs.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              <div className="flex flex-wrap gap-2">
                <ImportToolLibrary onImport={importLibrary} />
                <Button size="sm" variant="secondary" onClick={() => setEditing('new')}>
                  <Plus /> Custom bit
                </Button>
              </div>
              {editing === 'new' && (
                <BitForm
                  onSave={b => {
                    addCustom(b);
                    setEditing(null);
                  }}
                  onCancel={() => setEditing(null)}
                />
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Built in</CardTitle>
              <CardDescription>Always offered. Add your own bit of the same kind to use it instead.</CardDescription>
            </CardHeader>
            <CardContent>
              <ul className="flex flex-col divide-y text-[13px]" aria-label="Built in">
                {kBuiltInBits.map(b => (
                  <li key={`${b.number}|${b.name}`} className="flex items-center gap-2 py-2">
                    <span className="w-16 font-mono">⌀{b.diameter}</span>
                    <span className="grow">
                      {b.name}
                      <span className="text-muted-foreground">
                        {isBallBit(b) ? ' · ball end' : ''}
                        {b.flutes ? ` · ${b.flutes} flutes` : ''}
                        {b.feed ? ` · F${b.feed}` : ''} · T{b.number}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>

          {groups
            .filter(([, , list]) => list.length)
            .map(([title, description, list]) => (
              <Card key={title}>
                <CardHeader>
                  <CardTitle className="text-base">{title}</CardTitle>
                  <CardDescription>{description}</CardDescription>
                </CardHeader>
                <CardContent>
                  <ul className="flex flex-col divide-y text-[13px]" aria-label={title}>
                    {list.map(b => (
                      <li key={b.id} className="flex items-center gap-2 py-2">
                        {editing === b.id ? (
                          <BitForm
                            bit={b}
                            onSave={patch => {
                              updateBit(b.id, patch);
                              setEditing(null);
                            }}
                            onCancel={() => setEditing(null)}
                          />
                        ) : (
                          <>
                            <span className="w-16 font-mono">⌀{b.diameter}</span>
                            <span className="grow">
                              {b.name}
                              <span className="text-muted-foreground">
                                {isBallBit(b) ? ' · ball end' : ''}
                                {b.flutes ? ` · ${b.flutes} flutes` : ''}
                                {b.feed ? ` · F${b.feed}` : ''} · T{b.number}
                              </span>
                            </span>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="size-7"
                              aria-label={`Edit ${b.name}`}
                              onClick={() => setEditing(b.id)}>
                              <Pencil className="size-3.5" />
                            </Button>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="size-7"
                              aria-label={`Remove ${b.name}`}
                              onClick={() => removeBit(b.id)}>
                              <Trash2 className="size-3.5" />
                            </Button>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            ))}
        </div>
      </div>
    </div>
  );
}
