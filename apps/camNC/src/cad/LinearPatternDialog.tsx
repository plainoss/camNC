import {
  cadCuts,
  cadDirectionVector,
  cadDrawnOnSupports,
  CAD_IDENTITY_PLACEMENT,
  designSteps,
  designStepLabel,
  effectivePlacement,
  evaluateCadPart,
  isCadPart,
  isSpatialRemoval,
  placePoint,
  regionInteriorPoint,
  resolveDrawnPlacements,
  rotateVector,
  sketchRegions,
  CAD_CHORD_TOLERANCE,
  resolveExtrudeSteps,
  setPartPattern,
  type CadDocument,
  type CadDrawnOn,
  type CadPart,
  type CadPartPattern,
  type CadValueScope,
} from '@wbcnc/cad';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CadValueInput } from './CadValueInput';
import { useDesignUnits } from './designUnits';
import { FeatureDialog } from './FeatureDialog';
import type { CadConnectorPick } from './PartFeatureDialogs';
import { useDialogPreview } from './useDialogPreview';
import { drawnOnName } from './drawnOnName';
import type { DialogPartPicks } from './useDialogPartPick';
import './partCutDialog.css';

type Vec3 = [number, number, number];
type PatternType = 'part' | 'feature';
type Box = 'entities' | 'direction' | 'second' | 'skip';
type Grid = NonNullable<CadPartPattern['second']>;

/**
 * What a Linear pattern repeats: a part, as copies of it, or an Extrude → Remove drawn on a board's face, as its cuts
 * again along the board.
 */
const takes = (type: PatternType, part: CadPart | undefined) =>
  !!part &&
  (type === 'feature'
    ? !!part.remove && !isSpatialRemoval(part) && !!part.drawnOn && 'partId' in part.drawnOn.on && !part.drawnOn.on.copyId
    : isCadPart(part));

/**
 * The Linear pattern dialog: a Part pattern repeats the part picked into Entities to pattern, a Feature pattern the
 * Extrude → Remove picked from the feature list, each Instance count times, Distance apart along the edge picked for
 * Direction. A part or feature picked opens its pattern there; the pattern shows in the view once it has a direction.
 */
export function LinearPatternDialog({
  document,
  part,
  variables,
  onChange,
  onOk,
  onCancel,
  onPreview,
  pickPoint,
  pickPlane,
  partPicks,
}: {
  document: CadDocument;
  /** The step it opened on: a pattern of its own is edited, otherwise nothing is picked yet. */
  part: CadPart;
  variables: CadValueScope;
  onChange: (change: (document: CadDocument) => CadDocument) => void;
  onOk: () => void;
  onCancel: () => void;
  onPreview?: (document: CadDocument | null) => void;
  pickPoint?: (picked: ((pick: CadConnectorPick) => void) | null) => void;
  /** Starts picking a plane or a face, whose normal is then the direction; the pick comes back once. */
  pickPlane?: (picked: ((on: CadDrawnOn['on']) => void) | null) => void;
  partPicks?: DialogPartPicks;
}) {
  const { parseCadValue, lengthText } = useDesignUnits();
  const existing = part.pattern && !part.pattern.circular ? part.pattern : undefined;
  const suppressed = !!existing?.suppressed;
  const [type, setType] = useState<PatternType>(part.remove ? 'feature' : 'part');
  const [target, setTarget] = useState<string | null>(existing ? part.id : null);
  const [vector, setVector] = useState<Vec3 | null>(
    () => existing?.vector ?? (existing?.direction ? (cadDirectionVector(document, existing.direction) ?? null) : null)
  );
  // A direction picked as a plane or face is named for it.
  const [directionName, setDirectionName] = useState<{ direction?: string; second?: string }>(() =>
    existing?.direction ? { direction: drawnOnName(document, existing.direction.along) } : {}
  );
  const [distanceText, setDistanceText] = useState(
    existing ? (existing.spacingExpression ?? lengthText(existing.spacing)) : lengthText(25)
  );
  const [countText, setCountText] = useState(existing ? (existing.countExpression ?? String(existing.count)) : '2');
  const [centered, setCentered] = useState(!!existing?.centered);
  const [secondOn, setSecondOn] = useState(!!existing?.second);
  const [secondVector, setSecondVector] = useState<Vec3 | null>(existing?.second?.vector ?? null);
  const [secondDistanceText, setSecondDistanceText] = useState(
    existing?.second ? (existing.second.spacingExpression ?? lengthText(existing.second.spacing)) : lengthText(25)
  );
  const [secondCountText, setSecondCountText] = useState(
    existing?.second ? (existing.second.countExpression ?? String(existing.second.count)) : '1'
  );
  const [secondCentered, setSecondCentered] = useState(!!existing?.second?.centered);
  const [skipOn, setSkipOn] = useState(!!existing?.skipped?.length);
  const [skipped, setSkipped] = useState<[number, number][]>(existing?.skipped ?? []);
  const [active, setActive] = useState<Box>('entities');
  const [error, setError] = useState<string | null>(null);
  const seen = useRef(partPicks?.pick?.seq);
  useEffect(() => {
    const pick = partPicks?.pick;
    if (!pick || pick.seq === seen.current || existing) return;
    seen.current = pick.seq;
    if (active !== 'entities') return;
    const picked = document.parts.find(candidate => candidate.id === pick.partId);
    if (!takes(type, picked)) return setError(type === 'feature' ? 'Pick an Extrude that removes, in the feature list.' : 'Pick a part.');
    if (picked!.pattern) return setError(`${picked!.name} has a pattern already. Open it from the feature list to change it.`);
    setTarget(picked!.id);
    setError(null);
  }, [partPicks?.pick, active, type, document.parts, existing]);
  /** The next edge picked in the view sets a direction, along its positive world direction; Flip turns it round. */
  const pickDirection = (box: 'direction' | 'second' = 'direction') => {
    setActive(box);
    pickPoint?.(pick => {
      pickPlane?.(null);
      setActive('entities');
      setDirectionName(current => ({ ...current, [box]: undefined }));
      if (!pick.edge) return setError('Click close to an edge of a part.');
      const along = pick.edge.b.map((value, axis) => value - pick.edge!.a[axis]!) as Vec3;
      const main = along.reduce((best, value, axis) => (Math.abs(value) > Math.abs(along[best]!) ? axis : best), 0);
      const length = Math.hypot(...along) * Math.sign(along[main]!);
      (box === 'second' ? setSecondVector : setVector)(along.map(value => +(value / length).toFixed(9) || 0) as Vec3);
      setError(null);
    });
    // A plane or face picked instead goes along its normal.
    pickPlane?.(on => {
      pickPoint?.(null);
      setActive('entities');
      const normal = cadDirectionVector(document, { along: on });
      if (!normal) return setError('That plane or face can’t give a direction. Pick another.');
      (box === 'second' ? setSecondVector : setVector)(normal.map(value => +value.toFixed(9) || 0) as Vec3);
      setDirectionName(current => ({ ...current, [box]: drawnOnName(document, on) }));
      setError(null);
    });
  };
  useEffect(() => () => pickPoint?.(null), [pickPoint]);
  // Closed while picking a plane, the view stops picking. Only on closing: the picker given is a new one each time.
  const latestPickPlane = useRef(pickPlane);
  latestPickPlane.current = pickPlane;
  useEffect(() => () => latestPickPlane.current?.(null), []);
  // A direction picked as a plane or face is named for it.
  /** The grid position, [along the first direction, along the second], of the instance nearest a point on the board or part. */
  const instanceAt = (point: Vec3): [number, number] | null => {
    const step = target ? document.parts.find(candidate => candidate.id === target) : undefined;
    if (!step || !vector || !('pattern' in settings)) return null;
    const { count, spacing, centered: first, second } = settings.pattern;
    const rows = second?.count ?? 1;
    const minHalfSpacing =
      Math.min(count > 1 ? Math.abs(spacing) || Infinity : Infinity, second && rows > 1 ? Math.abs(second.spacing) || Infinity : Infinity) /
      2;
    if (type === 'feature') {
      const on = step.drawnOn?.on;
      if (!on || !('partId' in on)) return null;
      const placement = resolveDrawnPlacements(document).document.parts.find(candidate => candidate.id === on.partId)?.placement;
      const rotation = placement?.rotation;
      const local = (v: Vec3) => (rotation ? rotateVector([-rotation[0]!, -rotation[1]!, -rotation[2]!, rotation[3]!], v) : v);
      // The click, in the view's space, as the board's own x and y.
      const clicked = placement ? local(point.map((value, axis) => value - placement.position[axis]!) as Vec3) : point;
      const regions = sketchRegions(step.sketch, CAD_CHORD_TOLERANCE);
      const region = regions.find(candidate => step.regions?.includes(candidate.id)) ?? regions[0];
      const seed = region && regionInteriorPoint(region.points);
      if (!seed) return null;
      const flip = on.face === 'underside' ? -1 : 1;
      const [d1, d2] = [local(vector), second ? local(second.vector) : ([0, 0, 0] as Vec3)];
      let best: { at: [number, number]; distance: number } | null = null;
      for (let j = 0; j < rows; j++)
        for (let i = 0; i < count; i++) {
          const a = (i - (first ? Math.floor((count - 1) / 2) : 0)) * spacing,
            b = second ? (j - (second.centered ? Math.floor((rows - 1) / 2) : 0)) * second.spacing : 0;
          if (a === 0 && b === 0) continue;
          const x = flip * seed.x + d1[0] * a + d2[0] * b,
            y = seed.y + d1[1] * a + d2[1] * b;
          const distance = Math.hypot(x - clicked[0], y - clicked[1]);
          if (!best || distance < best.distance) best = { at: [i, j], distance };
        }
      return best && best.distance <= minHalfSpacing ? best.at : null;
    }
    const placed = step.drawnOn ? resolveDrawnPlacements(document).document : document;
    const placedPart = placed.parts.find(candidate => candidate.id === step.id) ?? step;
    const seedPlacement = effectivePlacement(placedPart, cadDrawnOnSupports(placed)) ?? CAD_IDENTITY_PLACEMENT;
    const evaluated = evaluateCadPart(placedPart).part;
    const outline = evaluated?.outline;
    let cx = 0,
      cy = 0,
      halfX = 0,
      halfY = 0;
    if (outline?.length) {
      let minX = Infinity,
        maxX = -Infinity,
        minY = Infinity,
        maxY = -Infinity;
      for (const p of outline) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      cx = (minX + maxX) / 2;
      cy = (minY + maxY) / 2;
      halfX = (maxX - minX) / 2;
      halfY = (maxY - minY) / 2;
    }
    const thickness = evaluated?.thickness ?? placedPart.thickness ?? 0;
    const cz = placedPart.symmetric ? 0 : (placedPart.drawnOn?.inward ? -thickness : thickness) / 2;
    const halfExtent = Math.hypot(halfX, halfY, thickness / 2);
    const seedCenter = placePoint(seedPlacement, [cx, cy, cz]);
    const reach = Number.isFinite(minHalfSpacing) ? Math.max(minHalfSpacing, halfExtent) : halfExtent;
    let best: { at: [number, number]; distance: number } | null = null;
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < count; i++) {
        if (i === 0 && j === 0) continue;
        if (j === 0 && existing?.excluded?.includes(i)) continue;
        const a = i * spacing,
          b = second ? j * second.spacing : 0;
        const x = seedCenter[0] + vector[0] * a + (second?.vector[0] ?? 0) * b,
          y = seedCenter[1] + vector[1] * a + (second?.vector[1] ?? 0) * b,
          z = seedCenter[2] + vector[2] * a + (second?.vector[2] ?? 0) * b;
        const distance = Math.hypot(x - point[0], y - point[1], z - point[2]);
        if (!best || distance < best.distance) best = { at: [i, j], distance };
      }
    return best && best.distance <= reach ? best.at : null;
  };
  const latestInstanceAt = useRef(instanceAt);
  latestInstanceAt.current = instanceAt;
  /** Each instance clicked in the view is skipped, or brought back, until another box is used. */
  const pickSkips = () => {
    setActive('skip');
    pickPlane?.(null);
    pickPoint?.(pick => {
      const at = latestInstanceAt.current(pick.surfacePoint ?? pick.point);
      if (at) {
        setSkipped(list =>
          list.some(([i, j]) => i === at[0] && j === at[1]) ? list.filter(([i, j]) => i !== at[0] || j !== at[1]) : [...list, at]
        );
        setError(null);
      } else setError('Click one of the pattern’s instances to skip it.');
      pickSkips();
    });
  };
  const settings = useMemo((): { error: string } | { pattern: Omit<CadPartPattern, 'id' | 'vector'> } => {
    const distance = parseCadValue(distanceText, { unit: 'mm', variables });
    const count = parseCadValue(countText, { unit: 'scalar', variables });
    if ('error' in distance) return { error: distance.error };
    if ('error' in count) return { error: count.error };
    if (!Number.isInteger(count.value) || count.value < 1) return { error: 'Use a whole number of instances, at least 1.' };
    const firstCentered = (type === 'feature' || (!secondOn && !skipOn)) && centered;
    const rowCentered = type === 'feature' && secondCentered;
    let second: Grid | undefined;
    if (secondOn && secondVector) {
      const along = parseCadValue(secondDistanceText, { unit: 'mm', variables });
      const rows = parseCadValue(secondCountText, { unit: 'scalar', variables });
      if ('error' in along) return { error: along.error };
      if ('error' in rows) return { error: rows.error };
      if (!Number.isInteger(rows.value) || rows.value < 1) return { error: 'Use a whole number of instances, at least 1.' };
      second = {
        vector: secondVector,
        count: rows.value,
        spacing: along.value,
        ...(along.expression && { spacingExpression: along.expression }),
        ...(rows.expression && { countExpression: rows.expression }),
        ...(rowCentered && { centered: true as const }),
      };
    }
    // One instance is taken: it adds nothing.
    // As many as a saved design can hold: each instance is its own copy to lay out.
    if (count.value * (second?.count ?? 1) > 200) return { error: 'Use at most 200 instances in all.' };
    // Skipped positions the grid no longer has, or the original's, are left out.
    const seed = [firstCentered ? Math.floor((count.value - 1) / 2) : 0, second?.centered ? Math.floor(((second?.count ?? 1) - 1) / 2) : 0];
    const kept = skipped.filter(([i, j]) => i < count.value && j < (second?.count ?? 1) && !(i === seed[0] && j === seed[1]));
    return {
      pattern: {
        axis: 'x' as const,
        count: count.value,
        spacing: distance.value,
        ...(distance.expression && { spacingExpression: distance.expression }),
        ...(count.expression && { countExpression: count.expression }),
        ...(firstCentered ? { centered: true as const } : { centered: undefined }),
        ...(second && { second }),
        ...(skipOn && kept.length && { skipped: kept }),
      },
    };
  }, [
    type,
    distanceText,
    countText,
    variables,
    parseCadValue,
    centered,
    secondOn,
    secondVector,
    secondDistanceText,
    secondCountText,
    secondCentered,
    skipOn,
    skipped,
  ]);
  const draft = useMemo(
    () =>
      target && vector && 'pattern' in settings
        ? setPartPattern(document, target, { ...settings.pattern, vector, ...(suppressed && { suppressed: true as const }) })
        : null,
    [document, target, vector, settings, suppressed]
  );
  useDialogPreview(draft, onPreview);
  // OK waits for what the pattern needs picked, as the other steps' dialogs do; what's typed is checked on accepting.
  const missing = !target
    ? type === 'feature'
      ? 'Pick the feature to pattern in the feature list.'
      : 'Pick the part to pattern.'
    : !vector
      ? 'Pick an edge for the direction.'
      : null;
  const accept = () => {
    const problem = missing ?? ('error' in settings ? settings.error : null);
    if (problem || !draft) return setError(problem ?? null);
    // Each instance of a feature pattern cuts the board as the feature does; one off the board, or out of its face, doesn't.
    if (type === 'feature' && 'pattern' in settings && !suppressed) {
      const resolved = resolveExtrudeSteps(draft).parts.flatMap(part => cadCuts(part).filter(cut => cut.removedBy === target));
      const own = resolved.filter(cut => !cut.id.includes('~')).length;
      const instances = settings.pattern.count * (settings.pattern.second?.count ?? 1) - (settings.pattern.skipped?.length ?? 0);
      if (resolved.length < own * instances)
        return setError('Some instances would fall off the board or out of its face. Change the distance, count or direction.');
    }
    onChange(() => draft);
    onOk();
  };
  const picked = target ? document.parts.find(candidate => candidate.id === target) : undefined;
  const name = picked && (picked.remove ? (designStepLabel(document, `${picked.id}:extrude`) ?? picked.name) : picked.name);
  const label = type === 'feature' ? 'Features to pattern' : 'Entities to pattern';
  const unsupported = 'Not available yet';
  return (
    <FeatureDialog
      title={existing ? (designStepLabel(document, existing.id) ?? 'Linear pattern') : nextLinearPatternLabel(document)}
      okDisabled={!!missing}
      okReason={missing}
      onOk={accept}
      onCancel={onCancel}
      acceptFromPartsList
      className="cad-part-cut-dialog">
      <label className="cad-number-field">
        Pattern type
        <select
          value={type}
          disabled={!!existing}
          onChange={event => {
            const nextType = event.target.value as PatternType;
            setType(nextType);
            setTarget(null);
            setActive('entities');
            setError(null);
            pickPoint?.(null);
            pickPlane?.(null);
            if (nextType === 'part' && (secondOn || skipOn)) setCentered(false);
          }}>
          <option value="part">Part pattern</option>
          <option value="feature">Feature pattern</option>
        </select>
      </label>
      {type === 'part' && (
        <div className="cad-feature-tabs" role="tablist" aria-label="Pattern operation">
          {['New', 'Add', 'Remove', 'Intersect'].map(choice => (
            <button
              key={choice}
              type="button"
              role="tab"
              aria-selected={choice === 'New'}
              disabled={choice !== 'New'}
              title={choice === 'New' ? undefined : unsupported}>
              {choice}
            </button>
          ))}
        </div>
      )}
      <div
        className="cad-feature-selection cad-part-cut-box"
        role="group"
        aria-label={label}
        data-active={active === 'entities' || undefined}
        onClick={() => {
          pickPoint?.(null);
          pickPlane?.(null);
          setActive('entities');
        }}>
        <small>{label}</small>
        <span className={name ? undefined : 'cad-feature-hint'}>
          {name ?? (type === 'feature' ? 'Click a feature in the feature list' : 'Click a part in the view or the parts list')}
        </span>
      </div>
      <div
        className="cad-feature-selection cad-part-cut-box"
        role="group"
        aria-label="Direction"
        data-active={active === 'direction' || undefined}
        onClick={() => pickDirection()}>
        <small>Direction</small>
        <span className={vector ? undefined : 'cad-feature-hint'}>
          {vector
            ? (directionName.direction ?? `Along an edge (${vector.map(value => +value.toFixed(3)).join(', ')})`)
            : active === 'direction'
              ? 'Click an edge'
              : 'Pick an edge'}
        </span>
      </div>
      {vector && (
        <button
          type="button"
          onClick={() => {
            setVector(vector.map(value => -value || 0) as Vec3);
            setDirectionName(current => ({ ...current, direction: undefined }));
          }}>
          Flip direction
        </button>
      )}
      <label className="cad-part-cut-clearance">
        Distance
        <CadValueInput
          bare
          value={distanceText}
          aria-label="Distance"
          spellCheck={false}
          onChange={event => setDistanceText(event.target.value)}
        />
      </label>
      <label className="cad-part-cut-clearance">
        Instance count
        <CadValueInput
          bare
          unit="scalar"
          value={countText}
          aria-label="Instance count"
          spellCheck={false}
          onChange={event => setCountText(event.target.value)}
        />
      </label>
      <label title={type === 'part' && (secondOn || skipOn) ? unsupported : undefined}>
        <input
          type="checkbox"
          checked={(type === 'feature' || (!secondOn && !skipOn)) && centered}
          disabled={type === 'part' && (secondOn || skipOn)}
          onChange={event => setCentered(event.target.checked)}
        />
        Centered
      </label>
      <label>
        <input
          type="checkbox"
          checked={secondOn}
          onChange={event => {
            setSecondOn(event.target.checked);
            if (event.target.checked) {
              if (type === 'part') setCentered(false);
              pickDirection('second');
            } else {
              pickPoint?.(null);
              pickPlane?.(null);
              setActive('entities');
            }
          }}
        />
        Second direction
      </label>
      {secondOn && (
        <div className="cad-part-pattern-second" role="group" aria-label="Second direction">
          <div
            className="cad-feature-selection cad-part-cut-box"
            role="group"
            aria-label="Second direction edge"
            data-active={active === 'second' || undefined}
            onClick={() => pickDirection('second')}>
            <small>Direction</small>
            <span className={secondVector ? undefined : 'cad-feature-hint'}>
              {secondVector
                ? (directionName.second ?? `Along an edge (${secondVector.map(value => +value.toFixed(3)).join(', ')})`)
                : active === 'second'
                  ? 'Click an edge'
                  : 'Pick an edge'}
            </span>
          </div>
          {secondVector && (
            <button
              type="button"
              onClick={() => {
                setSecondVector(secondVector.map(value => -value || 0) as Vec3);
                setDirectionName(current => ({ ...current, second: undefined }));
              }}>
              Flip direction
            </button>
          )}
          <label className="cad-part-cut-clearance">
            Distance
            <CadValueInput
              bare
              value={secondDistanceText}
              aria-label="Second distance"
              spellCheck={false}
              onChange={event => setSecondDistanceText(event.target.value)}
            />
          </label>
          <label className="cad-part-cut-clearance">
            Instance count
            <CadValueInput
              bare
              unit="scalar"
              value={secondCountText}
              aria-label="Second instance count"
              spellCheck={false}
              onChange={event => setSecondCountText(event.target.value)}
            />
          </label>
          <label title={type === 'feature' ? undefined : unsupported}>
            <input
              type="checkbox"
              aria-label="Centered second direction"
              checked={type === 'feature' && secondCentered}
              disabled={type !== 'feature'}
              onChange={event => setSecondCentered(event.target.checked)}
            />
            Centered
          </label>
        </div>
      )}
      {type === 'feature' && (
        <label title={unsupported}>
          <input type="checkbox" disabled />
          Reapply features
        </label>
      )}
      <label>
        <input
          type="checkbox"
          checked={skipOn}
          onChange={event => {
            setSkipOn(event.target.checked);
            if (event.target.checked) {
              if (type === 'part') setCentered(false);
              pickSkips();
            } else {
              pickPoint?.(null);
              pickPlane?.(null);
              setActive('entities');
            }
          }}
        />
        Skip instances
      </label>
      {skipOn && (
        <div
          className="cad-feature-selection cad-part-cut-box"
          role="group"
          aria-label="Instances to skip"
          data-active={active === 'skip' || undefined}
          onClick={pickSkips}>
          <small>Instances to skip</small>
          {skipped.length ? (
            <ul>
              {skipped.map(([i, j]) => (
                <li key={`${i},${j}`}>
                  ({i}, {j})
                  <button
                    type="button"
                    aria-label={`Bring back instance (${i}, ${j})`}
                    onClick={event => {
                      event.stopPropagation();
                      setSkipped(list => list.filter(([a, b]) => a !== i || b !== j));
                    }}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <span className="cad-feature-hint">Click the instances to skip in the view</span>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="cad-thickness-error">
          {error}
        </p>
      )}
    </FeatureDialog>
  );
}

/** A new Linear pattern's name, numbered after those the design has. */
function nextLinearPatternLabel(document: CadDocument): string {
  const made = designSteps(document).filter(step => /^Linear pattern \d+$/.test(step.label)).length;
  return `Linear pattern ${made + 1}`;
}
