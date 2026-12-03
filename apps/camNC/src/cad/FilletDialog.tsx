import { useDesignUnits } from './designUnits';
import {
  designStepLabel,
  designSteps,
  filletProblems,
  newCadId,
  type CadDocument,
  type CadEdgeFillet,
  type CadValueScope,
} from '@wbcnc/cad';
import { useEffect, useMemo, useState } from 'react';
import { CadValueInput } from './CadValueInput';
import { nextFilletLabel } from './drawnOnName';
import { FeatureDialog } from './FeatureDialog';
import { useDialogPreview } from './useDialogPreview';
import type { CadConnectorPick } from './PartFeatureDialogs';
import { pickedOf, pickKey, type Picked } from './edgePicks';

const kUnsupported = 'Not available yet';
/** A new Fillet starts at the radius the last one was given in this session, 1 mm at first. */
let lastRadius = 1;

/**
 * A Fillet step: edges through a part's thickness, and edges along its faces, picked in the view, rounded to a radius.
 * The part is rounded where it's made, and its sketch keeps its corners.
 */
export function FilletDialog({
  document,
  partId,
  filletId,
  variables,
  pickEdge,
  onSave,
  onPreview,
  onCancel,
}: {
  document: CadDocument;
  /** The part of the fillet being changed; a new one takes the part of the first edge picked. */
  partId?: string;
  filletId?: string;
  variables?: CadValueScope;
  /** Starts picking in the view; the next click on a part comes back once, and null stops it. */
  pickEdge?: (picked: ((pick: CadConnectorPick) => void) | null) => void;
  onSave: (document: CadDocument) => void;
  onPreview?: (document: CadDocument | null) => void;
  onCancel: () => void;
}) {
  const { parseCadValue, lengthText, formatLength, lengthUnit } = useDesignUnits();
  const fillet = document.parts.find(part => part.id === partId)?.fillets?.find(candidate => candidate.id === filletId);
  // One Fillet can round edges of several parts: each of them holds it, with its own edges.
  const [picked, setPicked] = useState<Picked[]>(() =>
    fillet
      ? document.parts.flatMap(part => {
          const held = part.fillets?.find(candidate => candidate.id === fillet.id);
          return held
            ? [...held.corners.map(corner => ({ partId: part.id, corner })), ...(held.rims ?? []).map(rim => ({ partId: part.id, rim }))]
            : [];
        })
      : []
  );
  const [radiusText, setRadiusText] = useState(fillet ? (fillet.radiusExpression ?? lengthText(fillet.radius)) : lengthText(lastRadius));
  const [error, setError] = useState<string | null>(null);
  // Edges are picked while the dialog is open, one click after another, each toggling its corner.
  useEffect(() => {
    const listen = () =>
      pickEdge?.(pick => {
        const found = pickedOf(document, pick);
        if ('error' in found) setError(found.error);
        else {
          setError(null);
          setPicked(current =>
            current.some(p => p.partId === found.partId && pickKey(p) === pickKey(found))
              ? current.filter(p => p.partId !== found.partId || pickKey(p) !== pickKey(found))
              : [...current, found]
          );
        }
        listen();
      });
    listen();
    return () => pickEdge?.(null);
    // The document a pick is read against is the one the dialog opened on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const owner = picked[0]?.partId ?? partId;
  const [featureId] = useState(() => fillet?.id ?? newCadId());
  const [lastStep] = useState(() => designSteps(document).at(-1)?.id);
  const holders = useMemo(
    () => new Set(fillet ? document.parts.filter(part => part.fillets?.some(f => f.id === fillet.id)).map(part => part.id) : []),
    [document, fillet]
  );
  const candidate = useMemo(() => {
    if (!owner) return null;
    // Clear the edited fillet in the preview when nothing is picked, so its original sharp edges can be selected again.
    const radius = picked.length ? parseCadValue(radiusText, { unit: 'mm', variables }) : null;
    if (radius && ('error' in radius || !(radius.value > 0))) return null;
    if (!picked.length && !fillet) return null;
    return {
      ...document,
      revision: document.revision + 1,
      parts: document.parts.map(part => {
        const own = picked.filter(p => p.partId === part.id);
        if (!own.length && !holders.has(part.id)) return part;
        const rest = (part.fillets ?? []).filter(f => f.id !== featureId);
        // The edited fillet cleared while nothing is picked, so its original sharp edges can be selected again.
        if (!own.length || !radius || 'error' in radius) return { ...part, fillets: rest };
        const rims = own.flatMap(p => ('rim' in p ? [p.rim] : []));
        const next: CadEdgeFillet = {
          // A new Fillet is listed last, below the step the list is shown through, wherever its parts' steps are.
          ...((fillet ? fillet.after : lastStep) && { after: fillet ? fillet.after : lastStep }),
          id: featureId,
          corners: own.flatMap(p => ('corner' in p ? [p.corner] : [])),
          ...(rims.length && { rims }),
          radius: radius.value,
          ...(radius.expression && { radiusExpression: radius.expression }),
        };
        const at = (part.fillets ?? []).findIndex(f => f.id === featureId);
        return { ...part, fillets: at < 0 ? [...rest, next] : [...rest.slice(0, at), next, ...rest.slice(at)] };
      }),
    };
  }, [document, radiusText, variables, owner, picked, featureId, fillet, holders, lastStep, parseCadValue]);
  useDialogPreview(candidate, onPreview);
  // Corners the radius can't take are left sharp where it's made: say so as it's previewed. It can still be kept, marked
  // as broken on its row, as a step with an error can be.
  const refusal =
    (candidate &&
      [...new Set(picked.map(p => p.partId))]
        .flatMap(id => {
          const owned = candidate.parts.find(part => part.id === id);
          return owned ? filletProblems(candidate, owned).filter(problem => problem.filletId === featureId) : [];
        })
        .at(0)?.message) ??
    null;
  const parsedRadius = parseCadValue(radiusText, { unit: 'mm', variables });
  const radiusValid = !('error' in parsedRadius) && parsedRadius.value > 0;
  const save = () => {
    const radius = parseCadValue(radiusText, { unit: 'mm', variables });
    if ('error' in radius) return setError(radius.error);
    if (!(radius.value > 0)) return setError('A fillet needs a radius.');
    if (!owner || !picked.length) return setError('Pick the edges to round.');
    lastRadius = radius.value;
    if (candidate) onSave(candidate);
  };
  // An edge is named for the feature that made it, as Edge of Extrude 1, and a face too; where it stands tells picked
  // edges apart. A cut's opening was made by the step that cut it.
  const madeBy = (partId: string, loopId?: string) => {
    const cutBy = loopId?.includes(':cut:') ? loopId.slice(0, loopId.indexOf(':cut:')) : undefined;
    // A piece a Split made has its edges from the extrude of the part it was split off.
    const holder = document.parts.find(part => part.id === partId);
    const made = holder?.extrudedWith ?? holder?.pieceOf?.partId;
    return (
      (cutBy && designStepLabel(document, `${cutBy}:extrude`)) ||
      designStepLabel(document, `${partId}:extrude`) ||
      (made && designStepLabel(document, `${made}:extrude`)) ||
      'a part'
    );
  };
  const edgeName = (pick: Picked) =>
    'rim' in pick
      ? pick.rim.face
        ? `Face of ${madeBy(pick.partId)}`
        : `Edge of ${madeBy(pick.partId, pick.rim.loops[0])}`
      : `Edge of ${madeBy(pick.partId)}`;
  const edgeAt = (pick: Picked, index: number) => {
    if ('rim' in pick) return `on the ${pick.rim.side === 'top' ? 'top' : 'underside'} ${index + 1}`;
    const part = document.parts.find(part => part.id === pick.partId);
    const point = part?.sketch.entities.find(entity => entity.type === 'point' && entity.id === pick.corner);
    return point?.type === 'point' ? `at ${formatLength(point.x)}, ${formatLength(point.y)} ${lengthUnit}` : `${index + 1}`;
  };
  return (
    <FeatureDialog
      // Once an edge is picked the fillet has its place among its part's steps, and the number that goes with it.
      title={designStepLabel(candidate ?? document, featureId) ?? nextFilletLabel(document)}
      okDisabled={!picked.length || !radiusValid}
      failing={
        !radiusValid && picked.length
          ? 'Failed to fillet selections. A parameter value is not valid.'
          : refusal && (/overlap/.test(refusal) ? 'Overlapping fillets.' : 'Failed to fillet selections.')
      }
      onOk={save}
      onCancel={onCancel}>
      <div className="cad-feature-tabs" role="tablist" aria-label="Fillet type">
        {['Edge', 'Full round'].map(choice => (
          <button
            key={choice}
            type="button"
            role="tab"
            aria-selected={choice === 'Edge'}
            disabled={choice !== 'Edge'}
            title={choice === 'Edge' ? undefined : kUnsupported}>
            {choice}
          </button>
        ))}
      </div>
      <div className="cad-feature-selection" data-active="">
        <small>Entities to fillet</small>
        {/* Rounded previews replace the original edges, so each selection also needs an explicit removal control. */}
        {!picked.length && <span className="cad-feature-hint">Click edges or faces in the view</span>}
        {!!picked.length && (
          <ul aria-label="Selected edges" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {picked.map((pick, index) => {
              const label = `${edgeName(pick)} ${edgeAt(pick, index)}`;
              return (
                <li
                  key={`${pick.partId}:${pickKey(pick)}`}
                  style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                  <span title={label}>{edgeName(pick)}</span>
                  <button
                    type="button"
                    aria-label={`Remove selected ${'rim' in pick && pick.rim.face ? 'face' : 'edge'}: ${label}`}
                    onClick={() => {
                      setError(null);
                      setPicked(current => current.filter(edge => edge.partId !== pick.partId || pickKey(edge) !== pickKey(pick)));
                    }}>
                    Remove
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {/* An edge through the board meets its neighbours at a sharp corner, so there's no tangent chain to carry on along. */}
      <label title={kUnsupported}>
        <input type="checkbox" checked disabled readOnly />
        Tangent propagation
      </label>
      <label className="cad-number-field">
        Measurement
        <select value="radius" disabled title={kUnsupported}>
          <option value="radius">Radius</option>
          <option value="distance">Control distance</option>
        </select>
      </label>
      <label className="cad-number-field">
        Radius
        <span>
          <CadValueInput
            bare
            aria-label="Radius"
            aria-invalid={radiusValid ? undefined : true}
            value={radiusText}
            onChange={event => setRadiusText(event.target.value)}
          />
        </span>
        {lengthUnit}
      </label>
      {['Asymmetric', 'Partial fillet', 'Variable fillet'].map(option => (
        <label key={option} title={kUnsupported}>
          <input type="checkbox" disabled />
          {option}
        </label>
      ))}
      <label title={kUnsupported}>
        <input type="checkbox" checked disabled readOnly />
        Allow edge overflow
      </label>
      <label title={kUnsupported}>
        <input type="checkbox" disabled />
        Smooth fillet corners
      </label>
      {/* A failing round says why on its title and row; only a pick that can't be taken says so here. */}
      {error && (
        <p role="alert" className="cad-thickness-error">
          {error}
        </p>
      )}
    </FeatureDialog>
  );
}
