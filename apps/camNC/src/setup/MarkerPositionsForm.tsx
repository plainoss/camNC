import { Hint } from '@/components/Hint';
import { useArucoTagSize, useCamSource, useSetArucoTagSize, useSetMarkerPositions, useMachineBoundsOrNull } from '@/store/store';
import { zodResolver } from '@hookform/resolvers/zod';
import { Button } from '@wbcnc/ui/components/button';
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@wbcnc/ui/components/form';
import { Input } from '@wbcnc/ui/components/input';
import { ExternalLink } from 'lucide-react';
import { Control, useForm } from 'react-hook-form';
import { Box2, Vector3 } from 'three';
import z from 'zod';
import { DownloadGcodeButton } from './DownloadGcodeButton';
import { MarkerBoundsButton, calculateDefaultMargin, calculateMarkersWithMargin } from './MarkerBoundsButton';

const markerSchema = z.object({
  x: z.coerce.number().finite(),
  y: z.coerce.number().finite(),
  z: z.coerce.number().finite(),
});

const schema = z.object({
  markers: z.tuple([markerSchema, markerSchema, markerSchema, markerSchema]),
  arucoTagSize: z.coerce.number().finite().positive().min(1).max(1000),
});

type MarkerFormData = z.infer<typeof schema>;

// Marker indices for a fixed set of four positions
const markerIndices = [0, 1, 2, 3] as const;
type MarkerIndex = (typeof markerIndices)[number];

// Sub-component to render x, y, z fields inline for a given marker
interface MarkerFieldsProps {
  control: Control<MarkerFormData>;
  index: MarkerIndex;
}
function MarkerFields({ control, index }: MarkerFieldsProps) {
  return (
    <div className="grid grid-cols-3 gap-2 items-end">
      <FormField
        control={control}
        name={`markers.${index}.x`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>x</FormLabel>
            <FormControl>
              <Input {...field} type="text" inputMode="decimal" className="h-8 font-mono tabular-nums" />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={control}
        name={`markers.${index}.y`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>y</FormLabel>
            <FormControl>
              <Input {...field} type="text" inputMode="decimal" className="h-8 font-mono tabular-nums" />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={control}
        name={`markers.${index}.z`}
        render={({ field }) => (
          <FormItem>
            <FormLabel>z</FormLabel>
            <FormControl>
              <Input {...field} type="text" inputMode="decimal" className="h-8 font-mono tabular-nums" />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </div>
  );
}

export function MarkerPositionsForm({ onConfirmed }: { onConfirmed: () => void }) {
  'use no memo';
  const bounds = useMachineBoundsOrNull();
  if (!bounds) {
    return <p role="alert">No machine bounds configured.</p>;
  }
  return <MarkerPositionsFormContent bounds={bounds} onConfirmed={onConfirmed} />;
}

function MarkerPositionsFormContent({ bounds, onConfirmed }: { bounds: Box2; onConfirmed: () => void }) {
  'use no memo';
  const camSource = useCamSource();
  const savedRaw = camSource?.markerPositions;
  const arucoTagSize = useArucoTagSize();
  const setMarkerPositions = useSetMarkerPositions();
  const setArucoTagSize = useSetArucoTagSize();

  // Calculate default markers with margin based on ArUco configuration
  const defaultMargin = calculateDefaultMargin(arucoTagSize);
  const machineDefaultMarkers = calculateMarkersWithMargin(bounds, defaultMargin);
  const defaultMarkers = savedRaw ? savedRaw.map(v => ({ x: v.x, y: v.y, z: v.z })) : machineDefaultMarkers;

  const form = useForm<MarkerFormData>({
    defaultValues: {
      markers: defaultMarkers,
      arucoTagSize: arucoTagSize,
    } as MarkerFormData,
    resolver: zodResolver(schema),
  });

  // Expose reset to restore machine-bound defaults
  const { watch } = form;
  const rawTagSize = watch('arucoTagSize');
  const parsedTagSize = Number(rawTagSize);
  const watchArucoTagSize = Number.isFinite(parsedTagSize) && parsedTagSize > 0 ? parsedTagSize : arucoTagSize;
  const tagSizeForDownload = String(rawTagSize ?? '').trim() === '' ? 0 : Number.isFinite(parsedTagSize) ? parsedTagSize : 0;

  const rawMarkers = watch('markers');
  const markerParseResults = rawMarkers.map(m => markerSchema.safeParse(m));
  const allMarkersValid = markerParseResults.every((r, idx) => {
    if (!r.success) return false;
    const raw = rawMarkers[idx] as Record<string, unknown> | undefined;
    return raw != null && ['x', 'y', 'z'].every(axis => String(raw[axis] ?? '').trim() !== '');
  });
  const parsedMarkers = markerParseResults.map(r => (r.success ? r.data : { x: 0, y: 0, z: 0 }));

  function handleMarkerBoundsApply(markers: Array<{ x: number; y: number; z: number }>) {
    form.setValue('markers', markers as any);
  }

  function onSubmit(data: MarkerFormData) {
    const vectors = data.markers.map(m => new Vector3(m.x, m.y, m.z));
    setMarkerPositions(vectors);
    setArucoTagSize(data.arucoTagSize);
    onConfirmed();
  }

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
        <Hint title="Marker Placement">
          <p className="mb-1">
            You need to place 4 markers on or near the wasteboard so they&apos;re visible in the camera view. You can do this in either of
            the following ways:
          </p>
          <ul className="list-disc list-inside space-y-1 ml-4">
            <li>
              Recommended: Add four small 40x40mm pockets to the wasteboard and place (3d) printed{' '}
              <a href="/aruco.pdf" target="_blank" rel="noopener noreferrer" className="text-blue-500 underline underline-offset-2">
                ArUco markers <ExternalLink className="size-4 inline-block" />
              </a>{' '}
              inside. They can be (re-)detected automatically (e.g. in case the camera or table moves). Pocketing gcode for 3.175mm (1/8in)
              endmill can be generated below for the positions entered.
            </li>
            <li>Or affix printed markers directly onto the wasteboard surface at the measured coordinates below.</li>
          </ul>
        </Hint>

        <div className="space-y-3">
          <FormField
            control={form.control}
            name="arucoTagSize"
            render={({ field }) => (
              <FormItem>
                <FormLabel>ArUco tag size (mm)</FormLabel>
                <FormControl>
                  <Input {...field} type="number" step="any" placeholder="30" className="max-w-44 font-mono" />
                </FormControl>
                <p className="text-xs text-muted-foreground">Size of the black border in mm (excluding white border)</p>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        <div>
          <h3 className="font-medium">Marker Positions (Centers of ArUco tags)</h3>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {markerIndices.map(i => (
            <div key={i} className="space-y-1.5 rounded-md border p-2.5">
              <p className="text-xs font-medium text-muted-foreground">Marker {i}</p>
              <MarkerFields control={form.control} index={i} />
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
          <DownloadGcodeButton points={parsedMarkers} tagSize={tagSizeForDownload} disabled={!allMarkersValid} />
          <MarkerBoundsButton bounds={bounds} arucoTagSize={watchArucoTagSize} onApply={handleMarkerBoundsApply} />
          <Button type="submit">Confirm</Button>
        </div>
      </form>
    </Form>
  );
}
