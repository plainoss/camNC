import {
  cadPartReferenceName,
  designSteps,
  overlappedParts,
  newCadId,
  updatePartCut,
  type CadBooleanOperation,
  type CadDocument,
  type CadPartCut,
} from '@wbcnc/cad';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FeatureDialog } from './FeatureDialog';
import { nextBooleanLabel } from './drawnOnName';
import { setPendingProblem } from './pendingProblem';
import { useDialogPreview } from './useDialogPreview';
import './partCutDialog.css';

type Box = 'tools' | 'targets';

export interface BooleanChange {
  operation: CadBooleanOperation;
  tools: string[];
  targets: string[];
  consumeTools?: true;
}

/** As the reference says it when a union's parts don't meet. */
const kNoChange = 'Boolean resulted in no geometry change. The parts either do not intersect or are totally contained.';

const kKeepToolsKey = 'camnc.boolean.keepTools';
function rememberedKeepTools(): boolean {
  try {
    return localStorage.getItem(kKeepToolsKey) === '1';
  } catch {
    return false;
  }
}
function rememberKeepTools(keep: boolean) {
  try {
    localStorage.setItem(kKeepToolsKey, keep ? '1' : '0');
  } catch {
    // Not remembered where storage isn't available.
  }
}

/**
 * The parts of a union's picks that meet the first picked of them that meets any, directly or through each other, in
 * the order picked: the group the union joins. Parts that meet none are left as they are.
 */
function meetingGroup(document: CadDocument, picked: readonly string[]): string[] {
  const meets = (a: string, b: string) => overlappedParts(document, a).includes(b) || overlappedParts(document, b).includes(a);
  const seed = picked.find(id => picked.some(other => other !== id && meets(id, other)));
  if (!seed) return [];
  const group = new Set([seed]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const id of picked)
      if (!group.has(id) && [...group].some(member => meets(member, id))) {
        group.add(id);
        grew = true;
      }
  }
  return picked.filter(id => group.has(id));
}

const kOperations: { id: CadBooleanOperation; label: string }[] = [
  { id: 'union', label: 'Union' },
  { id: 'subtract', label: 'Subtract' },
  { id: 'intersect', label: 'Intersect' },
];

/**
 * One Boolean step: Union joins the parts in Tools into the one made first; Subtract cuts the Tools out of the Targets;
 * Intersect keeps only what the Tools share, in the place of the one made first. A new one starts with nothing picked; parts are picked into the active box by
 * clicking them in the view or the parts list. Not kept, the tools are used up.
 */
export function BooleanDialog({
  document,
  step,
  pick,
  onPicked,
  onSave,
  onPreview,
  onRemove,
  onClose,
}: {
  document: CadDocument;
  /** The step being changed, or none for a new one. */
  step?: CadPartCut;
  /** The last part clicked, added to the box being filled or taken out of it. `seq` tells two clicks apart. */
  pick?: { partId: string; seq: number } | null;
  /** The parts in the boxes, for the view to show. */
  onPicked?: (picked: { tools: string[]; targets: string[] }) => void;
  onPreview?: (document: CadDocument | null) => void;
  onSave: (change: BooleanChange) => void;
  onRemove?: () => void;
  onClose: () => void;
}) {
  const [operation, setOperation] = useState<CadBooleanOperation>(step?.operation ?? 'union');
  // A union's parts are all tools, the first of them the one they're joined into.
  const [tools, setTools] = useState<string[]>(step ? (step.operation === 'subtract' ? step.tools : [...step.targets, ...step.tools]) : []);
  const [targets, setTargets] = useState<string[]>(step?.operation === 'subtract' ? step.targets : []);
  const [active, setActive] = useState<Box>('tools');
  // Keep tools stays as it was last used, from one Boolean to the next, as the reference keeps it.
  const [keepTools, setKeepTools] = useState(() => (step ? !step.consumeTools : rememberedKeepTools()));
  const [error, setError] = useState<string | null>(null);
  const seen = useRef(pick?.seq);
  useEffect(() => {
    if (!pick || pick.seq === seen.current) return;
    seen.current = pick.seq;
    const toggle = (list: string[]) => (list.includes(pick.partId) ? list.filter(id => id !== pick.partId) : [...list, pick.partId]);
    if (active === 'targets' && operation === 'subtract') setTargets(toggle);
    else {
      setTools(toggle);
      // A Subtract's first tool picked, its Targets take the next click.
      if (operation === 'subtract' && !targets.length && !tools.includes(pick.partId)) setActive('targets');
    }
    setError(null);
  }, [pick, active, operation, targets.length, tools]);
  useEffect(() => onPicked?.({ tools, targets: operation === 'subtract' ? targets : [] }), [tools, targets, operation, onPicked]);
  const result = useMemo<{ error: string } | { change: BooleanChange }>(() => {
    const consumeTools = keepTools ? undefined : (true as const);
    if (operation === 'subtract') {
      if (!tools.length || !targets.length) return { error: 'Pick the parts to subtract, and the parts to subtract them from.' };
      return { change: { operation, tools, targets, consumeTools } };
    }
    if (tools.length < 2) return { error: 'Pick at least two parts.' };
    // A union joins the parts that meet; one that meets none is left as it is, and with none meeting nothing changes.
    // An intersect keeps the place and name of the part made first, as before.
    const order = (id: string) => document.parts.findIndex(part => part.id === id);
    const joined = operation === 'union' ? meetingGroup(document, tools) : [...tools].sort((a, b) => order(a) - order(b));
    if (joined.length < 2) return { error: kNoChange };
    // A union keeps the place and name of the part picked first; a saved step keeps the part it made.
    const kept = step?.operation === operation && joined.includes(step.targets[0]!) ? step.targets[0] : undefined;
    const [first, ...rest] = kept ? [kept, ...joined.filter(id => id !== kept)] : joined;
    return { change: { operation, targets: [first!], tools: rest, consumeTools } };
  }, [operation, tools, targets, keepTools, document, step]);
  const [featureId] = useState(() => step?.id ?? newCadId());
  // Named as its row is, Boolean 1, 2, …: a new one after the highest there is.
  const [title] = useState(() => {
    const own = step && designSteps(document).find(listed => listed.partCutId === step.id)?.label;
    return own ?? nextBooleanLabel(document);
  });
  // Its row says why it can't be made yet: what's still to pick, or a part subtracted from itself.
  const selfSubtract = operation === 'subtract' && tools.some(id => targets.includes(id));
  const rowProblem = selfSubtract
    ? 'Boolean operation failed to return a valid part.'
    : 'error' in result
      ? result.error === kNoChange
        ? null
        : result.error
      : null;
  useEffect(() => {
    setPendingProblem(rowProblem);
    return () => setPendingProblem(null);
  }, [rowProblem]);
  const candidate = useMemo(() => {
    if ('error' in result) return null;
    if (step) return updatePartCut(document, step.id, { ...result.change, consumeTools: result.change.consumeTools });
    const added: CadPartCut = { id: featureId, clearance: 0, ...result.change };
    if (!added.consumeTools) delete added.consumeTools;
    return {
      ...document,
      revision: document.revision + 1,
      partCuts: [...(document.partCuts ?? []), added],
      ...(document.operationOrder && { operationOrder: [...document.operationOrder, featureId] }),
    };
  }, [document, result, step, featureId]);
  useDialogPreview(candidate, onPreview);
  const name = (id: string) => cadPartReferenceName(document, id) ?? 'a removed part';
  const missing = 'error' in result ? result.error : null;
  // Parts picked into both boxes are a mistake to say out loud, not only on the disabled OK.
  const shown = error;
  // Said in a banner, as the reference does: a union that changes nothing, or a subtract whose tools miss its targets.
  const meets = (a: string, b: string) => overlappedParts(document, a).includes(b) || overlappedParts(document, b).includes(a);
  const banner =
    missing === kNoChange
      ? kNoChange
      : operation === 'subtract' && tools.length && targets.length && !tools.some(tool => targets.some(target => meets(tool, target)))
        ? 'Selected tools and targets do not intersect.'
        : null;
  const box = (which: Box, label: string, chosen: string[], choose: (ids: string[]) => void) => (
    <div
      className="cad-feature-selection cad-part-cut-box"
      role="group"
      aria-label={label}
      data-active={active === which || undefined}
      // A Subtract's Targets are required: red until one is picked.
      data-required={which === 'targets' && !chosen.length ? '' : undefined}
      onClick={() => setActive(which)}>
      <small>{label}</small>
      {chosen.length ? (
        <ul>
          {chosen.map(id => (
            <li key={id}>
              {name(id)}
              <button
                type="button"
                aria-label={`Take ${name(id)} out of ${label.toLowerCase()}`}
                onClick={event => {
                  event.stopPropagation();
                  choose(chosen.filter(candidate => candidate !== id));
                }}>
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <span className="cad-feature-hint">{active === which ? 'Click parts in the view or the parts list' : 'None yet'}</span>
      )}
    </div>
  );
  return (
    <FeatureDialog
      title={title}
      // OK waits for the parts the operation needs, as the other steps' dialogs do.
      okDisabled={!!missing}
      okReason={missing}
      onOk={() => ('error' in result ? setError(result.error) : onSave(result.change))}
      onCancel={onClose}
      acceptFromPartsList
      className="cad-part-cut-dialog">
      <div className="cad-feature-tabs" role="tablist" aria-label="Boolean type">
        {kOperations.map(choice => (
          <button
            key={choice.id}
            type="button"
            role="tab"
            aria-selected={operation === choice.id}
            onClick={() => {
              setOperation(choice.id);
              setActive('tools');
              setError(null);
            }}>
            {choice.label}
          </button>
        ))}
      </div>
      {box('tools', 'Tools', tools, setTools)}
      {/* Subtract's Targets come after its Tools, and are picked once the Tools are. */}
      {operation === 'subtract' && box('targets', 'Targets', targets, setTargets)}
      {operation === 'subtract' && (
        <label title="Not available yet">
          <input type="checkbox" disabled />
          Offset
        </label>
      )}
      <label>
        <input
          type="checkbox"
          checked={keepTools}
          onChange={event => {
            setKeepTools(event.target.checked);
            rememberKeepTools(event.target.checked);
          }}
        />
        Keep tools
      </label>
      {banner && (
        <p role="status" className="cad-feature-banner">
          {banner}
        </p>
      )}
      {shown && (
        <p role="alert" className="cad-thickness-error">
          {shown}
        </p>
      )}
      {onRemove && (
        <div className="cad-part-cut-actions">
          <button type="button" onClick={onRemove}>
            Delete step
          </button>
        </div>
      )}
    </FeatureDialog>
  );
}
