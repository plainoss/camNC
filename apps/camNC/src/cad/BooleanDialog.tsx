import {
  cadPartReferenceName,
  designSteps,
  newCadId,
  updatePartCut,
  type CadBooleanOperation,
  type CadDocument,
  type CadPartCut,
} from '@wbcnc/cad';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FeatureDialog } from './FeatureDialog';
import { useDialogPreview } from './useDialogPreview';
import './partCutDialog.css';

type Box = 'tools' | 'targets';

export interface BooleanChange {
  operation: CadBooleanOperation;
  tools: string[];
  targets: string[];
  consumeTools?: true;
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
  const [keepTools, setKeepTools] = useState(!!step && !step.consumeTools);
  const [error, setError] = useState<string | null>(null);
  const seen = useRef(pick?.seq);
  useEffect(() => {
    if (!pick || pick.seq === seen.current) return;
    seen.current = pick.seq;
    const toggle = (list: string[]) => (list.includes(pick.partId) ? list.filter(id => id !== pick.partId) : [...list, pick.partId]);
    if (active === 'targets' && operation === 'subtract') setTargets(toggle);
    else setTools(toggle);
    setError(null);
  }, [pick, active, operation]);
  useEffect(() => onPicked?.({ tools, targets: operation === 'subtract' ? targets : [] }), [tools, targets, operation, onPicked]);
  const result = useMemo<{ error: string } | { change: BooleanChange }>(() => {
    const consumeTools = keepTools ? undefined : (true as const);
    if (operation === 'subtract') {
      if (!tools.length || !targets.length) return { error: 'Pick the parts to subtract, and the parts to subtract them from.' };
      if (tools.some(id => targets.includes(id))) return { error: 'A part can’t be subtracted from itself.' };
      return { change: { operation, tools, targets, consumeTools } };
    }
    if (tools.length < 2) return { error: 'Pick at least two parts.' };
    // The part made keeps the place and name of the one made first; a saved step keeps the part it made.
    const order = (id: string) => document.parts.findIndex(part => part.id === id);
    const kept = step?.operation === operation && tools.includes(step.targets[0]!) ? step.targets[0] : undefined;
    const sorted = [...tools].sort((a, b) => order(a) - order(b));
    const [first, ...rest] = kept ? [kept, ...sorted.filter(id => id !== kept)] : sorted;
    return { change: { operation, targets: [first!], tools: rest, consumeTools } };
  }, [operation, tools, targets, keepTools, document.parts, step]);
  const [featureId] = useState(() => step?.id ?? newCadId());
  // Named as its row is, Boolean 1, 2, …: a new one after the highest there is.
  const [title] = useState(() => {
    const labels = designSteps(document).map(listed => listed.label);
    const own = step && designSteps(document).find(listed => listed.partCutId === step.id)?.label;
    if (own) return own;
    const numbers = labels.map(label => Number(/^Boolean (\d+)$/.exec(label)?.[1] ?? 0));
    return `Boolean ${Math.max(0, ...numbers) + 1}`;
  });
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
  const shown = error ?? (operation === 'subtract' && tools.some(id => targets.includes(id)) ? missing : null);
  const box = (which: Box, label: string, chosen: string[], choose: (ids: string[]) => void) => (
    <div
      className="cad-feature-selection cad-part-cut-box"
      role="group"
      aria-label={label}
      data-active={active === which || undefined}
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
      <label>
        <input type="checkbox" checked={keepTools} onChange={event => setKeepTools(event.target.checked)} />
        Keep tools
      </label>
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
