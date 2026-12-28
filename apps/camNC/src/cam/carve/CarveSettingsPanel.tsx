import { useMemo, type ReactNode } from 'react';
import { toolIdentityKey, vConeDepth, type LibraryTool } from '@wbcnc/cam';
import { Button } from '@wbcnc/ui/components/button';
import { NumberInput } from '@/cam/NumberInput';
import { CarvingCutoutToggle, kCutoutSelection } from '@/cam/CarvingCutout';
import { kVBits, type CarvingV1 } from '@/cam/carving';
import { useToolLibrary, type StoredBit } from '@/cam/toolLibrary';
import { AlertTriangle } from 'lucide-react';
import { CarvePanelHeader } from './CarveTools';
import { carveFlatBottoms } from './carveDepthPreview';

/** A dragged board edge or a typed board size stays between these limits. */
export const kBoardLeast = 20;
export const kBoardMost = 2000;

const kCustomActiveValue = 'custom:active';
const positiveOpt = (v: number | undefined) => (v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined);

/** Normalize a library V-bit (`shape === 'v'`) into a `validateTool`-safe `LibraryTool` while preserving cutting data. */
function normalizeLibraryVBit(bit: StoredBit): LibraryTool {
  const diameter = Number.isFinite(bit.diameter) && bit.diameter > 0 ? bit.diameter : 6;
  const angle = bit.angle !== undefined && Number.isFinite(bit.angle) && bit.angle > 0 && bit.angle < 180 ? bit.angle : 90;
  const tipDiameter =
    bit.tipDiameter !== undefined && Number.isFinite(bit.tipDiameter) && bit.tipDiameter >= 0 && bit.tipDiameter < diameter
      ? bit.tipDiameter
      : 0;
  const number = Number.isInteger(bit.number) && bit.number >= 0 ? bit.number : 1;
  const stepover =
    bit.stepover !== undefined && Number.isFinite(bit.stepover) && bit.stepover >= 0.001 && bit.stepover <= diameter
      ? bit.stepover
      : undefined;
  return {
    number,
    diameter,
    shape: 'v',
    angle,
    tipDiameter,
    name: bit.name || `${angle}° V-bit ⌀${diameter}`,
    ...(bit.guid !== undefined && { guid: bit.guid }),
    ...(bit.flutes !== undefined && Number.isInteger(bit.flutes) && bit.flutes > 0 && { flutes: bit.flutes }),
    ...(positiveOpt(bit.fluteLength) !== undefined && { fluteLength: positiveOpt(bit.fluteLength) }),
    ...(positiveOpt(bit.stickout) !== undefined && { stickout: positiveOpt(bit.stickout) }),
    ...(positiveOpt(bit.feed) !== undefined && { feed: positiveOpt(bit.feed) }),
    ...(positiveOpt(bit.plungeFeed) !== undefined && { plungeFeed: positiveOpt(bit.plungeFeed) }),
    ...(positiveOpt(bit.rampFeed) !== undefined && { rampFeed: positiveOpt(bit.rampFeed) }),
    ...(positiveOpt(bit.leadFeed) !== undefined && { leadFeed: positiveOpt(bit.leadFeed) }),
    ...(positiveOpt(bit.leadOutFeed) !== undefined && { leadOutFeed: positiveOpt(bit.leadOutFeed) }),
    ...(positiveOpt(bit.finishFeed) !== undefined && { finishFeed: positiveOpt(bit.finishFeed) }),
    ...(positiveOpt(bit.reducedFeed) !== undefined && { reducedFeed: positiveOpt(bit.reducedFeed) }),
    ...(positiveOpt(bit.transitionFeed) !== undefined && { transitionFeed: positiveOpt(bit.transitionFeed) }),
    ...(positiveOpt(bit.rpm) !== undefined && { rpm: positiveOpt(bit.rpm) }),
    ...(positiveOpt(bit.stepdown) !== undefined && { stepdown: positiveOpt(bit.stepdown) }),
    ...(stepover !== undefined && { stepover }),
    ...(positiveOpt(bit.finalFeedFactor) !== undefined && { finalFeedFactor: positiveOpt(bit.finalFeedFactor) }),
    ...(bit.presetId !== undefined && { presetId: bit.presetId }),
    ...(bit.presetName !== undefined && { presetName: bit.presetName }),
    ...(bit.presets !== undefined && { presets: bit.presets }),
  };
}

function sameVBit(a: LibraryTool, b: LibraryTool): boolean {
  if (a.guid || b.guid) return a.guid === b.guid;
  return toolIdentityKey(a) === toolIdentityKey(b) && a.name === b.name;
}

function sameCutting(a: LibraryTool, b: LibraryTool): boolean {
  return a.feed === b.feed && a.plungeFeed === b.plungeFeed && a.rpm === b.rpm && a.stepdown === b.stepdown;
}

/**
 * The Board and bit panel: in job order, the board you clamp down, then the bit and depth that carve it, then cutting it
 * out. It opens from the board's toolbar, so these settings no longer sit under whatever else the sidebar shows.
 */
export function CarveSettingsPanel({
  carving,
  size,
  thickness,
  flatBitName,
  taped,
  onCarving,
  onBoard,
  onSelect,
  onClose,
}: {
  carving: CarvingV1;
  size: { w: number; h: number };
  thickness: number;
  flatBitName: string;
  taped: boolean;
  onCarving: (next: CarvingV1) => void;
  onBoard: (change: Partial<{ w: number; h: number; thickness: number }>) => void;
  onSelect: (id: string | null) => void;
  onClose: () => void;
}) {
  const storedBits = useToolLibrary(s => s.bits);
  const libraryVBits = storedBits.filter(b => b.shape === 'v').map(bit => ({ id: bit.id, tool: normalizeLibraryVBit(bit) }));
  const builtInExact = kVBits.find(b => sameVBit(carving.vBit, b) && sameCutting(carving.vBit, b));
  const libraryMatch = builtInExact ? undefined : libraryVBits.find(entry => sameVBit(carving.vBit, entry.tool));
  const builtInMatch = builtInExact ?? (libraryMatch ? undefined : kVBits.find(b => sameVBit(carving.vBit, b)));
  const selectedBitValue = builtInMatch ? String(builtInMatch.number) : libraryMatch ? `lib:${libraryMatch.id}` : kCustomActiveValue;

  const cone = vConeDepth(carving.vBit);
  const flatFrom =
    (carving.vBit.tipDiameter ?? 0) + 2 * (Math.min(carving.maxDepth, cone) / Math.tan(((carving.vBit.angle ?? 90) * Math.PI) / 360));
  const { angle, diameter, tipDiameter } = carving.vBit;
  const hasFlatBottoms = useMemo(
    () => carving.region.length > 0 && carveFlatBottoms(carving.region, { angle, diameter, tipDiameter }, carving.maxDepth).length > 0,
    [carving.region, angle, diameter, tipDiameter, carving.maxDepth]
  );
  const depthTooDeep = carving.maxDepth >= thickness;
  const clampedDepth = thickness > 1.2 ? +(thickness - 1).toFixed(1) : Math.max(0.1, +(thickness * 0.5).toFixed(1));
  return (
    <>
      <CarvePanelHeader title="Board and bit" onClose={onClose} />
      <Section title="Board">
        <div className="grid grid-cols-3 gap-2">
          <Field label="Width" id="carve-board-w">
            <NumberInput id="carve-board-w" value={size.w} min={kBoardLeast} max={kBoardMost} unit="mm" onCommit={w => onBoard({ w })} />
          </Field>
          <Field label="Height" id="carve-board-h">
            <NumberInput id="carve-board-h" value={size.h} min={kBoardLeast} max={kBoardMost} unit="mm" onCommit={h => onBoard({ h })} />
          </Field>
          <Field label="Thick" id="carve-board-t">
            <NumberInput id="carve-board-t" value={thickness} min={3} max={100} unit="mm" onCommit={t => onBoard({ thickness: t })} />
          </Field>
        </div>
        <p className="text-xs text-muted-foreground">
          Measure the board&rsquo;s thickness: Z0 is its underside, so a thicker board carves deeper and wider.
        </p>
      </Section>
      <Section title="Bit and depth">
        <Field label="V-bit" id="carve-bit">
          <select
            id="carve-bit"
            className="h-9 rounded-[8px] border border-outline/75 bg-surface-container-lowest px-2.5 text-sm text-on-surface outline-none focus-visible:border-primary focus-visible:ring-1 focus-visible:ring-primary dark:bg-surface-container-highest"
            value={selectedBitValue}
            onChange={e => {
              const value = e.target.value;
              if (value === kCustomActiveValue) return;
              if (value.startsWith('lib:')) {
                const match = libraryVBits.find(entry => `lib:${entry.id}` === value);
                if (match) onCarving({ ...carving, vBit: match.tool });
                return;
              }
              const builtIn = kVBits.find(b => String(b.number) === value);
              if (builtIn) onCarving({ ...carving, vBit: builtIn });
            }}>
            {kVBits.map(b => (
              <option key={b.number} value={String(b.number)}>
                {b.name}
              </option>
            ))}
            {libraryVBits.map(({ id, tool }) => (
              <option key={`lib:${id}`} value={`lib:${id}`}>
                {tool.name}
              </option>
            ))}
            {selectedBitValue === kCustomActiveValue && <option value={kCustomActiveValue}>{carving.vBit.name}</option>}
          </select>
        </Field>
        <Field label="Deepest (mm)" id="carve-depth">
          <NumberInput
            id="carve-depth"
            value={carving.maxDepth}
            min={0.2}
            max={thickness - 1}
            minExclusive
            unit="mm"
            onCommit={maxDepth => onCarving({ ...carving, maxDepth })}
          />
        </Field>
        {depthTooDeep && (
          <div
            role="status"
            data-testid="carve-depth-warning"
            className="grid gap-2 rounded-[12px] border border-tertiary/35 bg-tertiary-container/80 p-2.5 text-xs text-on-tertiary-container">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span>
                Deepest cut ({carving.maxDepth} mm) must be less than the {thickness} mm board.
              </span>
            </div>
            <div>
              <Button type="button" variant="outline" size="sm" onClick={() => onCarving({ ...carving, maxDepth: clampedDepth })}>
                Clamp to {clampedDepth} mm
              </Button>
            </div>
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          Strokes wider than {flatFrom.toFixed(1)} mm get a flat bottom
          {carving.maxDepth > cone
            ? `: the bit's cone is only ${cone.toFixed(1)} mm deep${carving.maxDepth < thickness ? `, capping cut depth at ${cone.toFixed(1)} mm` : ''}`
            : ''}
          .
        </p>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={carving.clearWithFlat}
            onChange={e => onCarving({ ...carving, clearWithFlat: e.target.checked })}
          />
          <span>
            Clear flat bottoms with the {flatBitName} first
            <span className="block text-xs text-muted-foreground">
              {carving.region.length > 0 && !hasFlatBottoms
                ? 'No flat bottoms at this depth — the V-bit alone cuts everything.'
                : 'Otherwise the V-bit clears them: one bit, slower.'}
            </span>
          </span>
        </label>
      </Section>
      <Section title="Cut out">
        <CarvingCutoutToggle
          carving={carving}
          taped={taped}
          bitName={flatBitName}
          onChange={cutout => {
            onCarving({ ...carving, cutout });
            onSelect(cutout ? kCutoutSelection : null);
          }}
        />
      </Section>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-3 border-t pt-4 first-of-type:border-t-0 first-of-type:pt-0" aria-label={title}>
      <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{title}</h4>
      {children}
    </section>
  );
}

function Field({ label, id, children }: { label: string; id: string; children: ReactNode }) {
  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </label>
      {children}
    </div>
  );
}
