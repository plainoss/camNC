import {
  cadPartReferenceName,
  cadPartReferenceOwner,
  kJointHousing,
  newCadId,
  updatePartCut,
  type CadDocument,
  type CadJointStyle,
  type CadPartCut,
  type CadPartJoint,
  type CadValueScope,
} from '@wbcnc/cad';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CadValueInput } from './CadValueInput';
import { useDesignUnits } from './designUnits';
import { FeatureDialog } from './FeatureDialog';
import { useReliefBit } from './reliefBit';
import { useDialogPreview } from './useDialogPreview';
import './partCutDialog.css';

/** Room left on each side of a tenon when the design has no fit variable: a glue fit. */
const kDefaultFit = '0.1';
/** A mortise part at least this thick is solid stock: a tenon goes into it rather than tabs through it. */
const kSolidThickness = 30;

type Box = 'tools' | 'targets';

export interface JointChange {
  tools: string[];
  targets: string[];
  clearance: number;
  clearanceExpression?: string;
  joint: CadPartJoint;
  /** Always present, so Inherit clears a saved override. */
  cornerRelief: CadPartCut['cornerRelief'];
}

const kStyles: { value: CadJointStyle; label: string; hint: string }[] = [
  { value: 'tabs', label: 'Tabs and slots', hint: 'Tabs on the tenon part’s end through slots in the other part. Both are 2D profiles.' },
  {
    value: 'tenon',
    label: 'Full-thickness tenon',
    hint: 'Edge shoulders only: the tenon is part of the rail’s outline, its mortise a pocket from the face it meets.',
  },
  {
    value: 'flush',
    label: 'Flush tenon',
    hint: 'Shouldered down from the top face to half thickness, so the rail’s other face stays flush.',
  },
  {
    value: 'housed',
    label: 'Housed tenon',
    hint: 'The whole rail end is let in a little, then the tenon goes deeper. Stops rails twisting and hides gaps.',
  },
];

/**
 * A Joint step: pick the tenon parts and the mortise parts, and the joint goes where they meet. The tenon parts get tabs
 * or a tenon drawn into their outline, and the mortise parts slots, mortises or a housing to take them, with the fit's
 * clearance and bones for the bit. Every field left blank follows the parts: a blank length goes through for tabs.
 */
export function JointDialog({
  document,
  step,
  tool,
  variables,
  pick,
  onPicked,
  onSave,
  onPreview,
  onRemove,
  onClose,
}: {
  document: CadDocument;
  step?: CadPartCut;
  /** The part a new joint starts out with as its tenon part, such as the selected one. */
  tool?: string;
  variables?: CadValueScope;
  pick?: { partId: string; seq: number } | null;
  onPicked?: (picked: { tools: string[]; targets: string[] }) => void;
  onPreview?: (document: CadDocument | null) => void;
  onSave: (change: JointChange) => void;
  onRemove?: () => void;
  onClose: () => void;
}) {
  const { parseCadValue, lengthText, lengthUnit } = useDesignUnits();
  const fit = ['fit', 'tolerance', 'tollerance', 'clearance'].find(name => variables && Object.hasOwn(variables, name));
  const [tools, setTools] = useState<string[]>(step?.tools ?? (tool ? [tool] : []));
  const [targets, setTargets] = useState<string[]>(step?.targets ?? []);
  const [active, setActive] = useState<Box>(step || !tool ? 'tools' : 'targets');
  const saved = step?.joint;
  const [style, setStyle] = useState<CadJointStyle>(saved?.style ?? 'tabs');
  // A new joint picks its style from the first mortise part until a style is chosen.
  const styleChosen = useRef(!!saved);
  const text = (value: number | undefined) => (value === undefined ? '' : lengthText(value));
  const [countText, setCountText] = useState(saved?.count === undefined ? '' : String(saved.count));
  const [widthText, setWidthText] = useState(text(saved?.width));
  const [depthText, setDepthText] = useState(text(saved?.depth));
  const [shoulderText, setShoulderText] = useState(text(saved?.shoulder));
  const [housingText, setHousingText] = useState(text(saved?.housing));
  const [fitText, setFitText] = useState(
    step ? (step.clearanceExpression ?? lengthText(step.clearance)) : (fit ?? lengthText(Number(kDefaultFit)))
  );
  const plannedBit = useReliefBit();
  const [bones, setBones] = useState(step ? step.cornerRelief !== null : true);
  const [diameterText, setDiameterText] = useState(
    step?.cornerRelief ? (step.cornerRelief.diameterExpression ?? lengthText(step.cornerRelief.diameter)) : lengthText(plannedBit)
  );
  const [error, setError] = useState<string | null>(null);
  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter(candidate => candidate !== id) : [...list, id]);
  const seen = useRef(pick?.seq);
  useEffect(() => {
    if (!pick || pick.seq === seen.current) return;
    seen.current = pick.seq;
    if (active === 'tools') setTools(list => toggle(list, pick.partId));
    else setTargets(list => toggle(list, pick.partId));
    setError(null);
  }, [pick, active]);
  useEffect(() => onPicked?.({ tools, targets }), [tools, targets, onPicked]);
  useEffect(() => {
    if (styleChosen.current || !targets.length) return;
    const thickness = cadPartReferenceOwner(document, targets[0]!)?.thickness ?? 0;
    setStyle(thickness >= kSolidThickness ? 'tenon' : 'tabs');
  }, [document, targets]);
  const [featureId] = useState(() => step?.id ?? newCadId());

  const result = useMemo<{ error: string } | { change: JointChange }>(() => {
    if (!tools.length || !targets.length) return { error: 'Pick at least one tenon part, and one mortise part it meets.' };
    const owner = (id: string) => cadPartReferenceOwner(document, id)?.id;
    if (tools.some(id => targets.some(target => owner(target) === owner(id))))
      return { error: 'A part can’t be both a tenon part and a mortise part of one joint.' };
    /** A blank field follows the parts; a filled one must be a positive length. */
    const optional = (value: string, label: string, unit: 'mm' | 'scalar' = 'mm', zero = false) => {
      if (!value.trim()) return { value: undefined };
      const parsed = parseCadValue(value, { unit, variables });
      if ('error' in parsed) return { error: `${label}: ${parsed.error}` };
      if (zero ? parsed.value < 0 : !(parsed.value > 0))
        return { error: `${label} must be greater than ${zero ? 'or equal to ' : ''}zero.` };
      return { value: parsed.value };
    };
    const count = optional(countText, 'Tabs', 'scalar');
    if ('error' in count) return { error: count.error! };
    if (count.value !== undefined && !Number.isInteger(count.value)) return { error: 'Use a whole number of tabs.' };
    const width = optional(widthText, 'Width'),
      depth = optional(depthText, 'Length'),
      shoulder = optional(shoulderText, 'Shoulder', 'mm', true),
      housing = optional(housingText, 'Housing');
    for (const field of [width, depth, shoulder, housing]) if ('error' in field) return { error: field.error! };
    const parsedFit = parseCadValue(fitText, { unit: 'mm', variables });
    if ('error' in parsedFit) return { error: parsedFit.error };
    if (parsedFit.value < 0) return { error: 'A fit can’t be less than nothing.' };
    let cornerRelief: CadPartCut['cornerRelief'] = null;
    if (bones) {
      const diameter = parseCadValue(diameterText, { unit: 'mm', variables });
      if ('error' in diameter) return { error: diameter.error };
      if (!(diameter.value > 0)) return { error: 'Bone corners need a bit diameter greater than zero.' };
      cornerRelief = { diameter: diameter.value, ...(diameter.expression && { diameterExpression: diameter.expression }) };
    }
    const joint: CadPartJoint = {
      style,
      ...(count.value !== undefined && { count: count.value }),
      ...(width.value !== undefined && { width: width.value }),
      ...(depth.value !== undefined && { depth: depth.value }),
      ...(shoulder.value !== undefined && { shoulder: shoulder.value }),
      ...(style === 'housed' && housing.value !== undefined && { housing: housing.value }),
    };
    return {
      change: { tools, targets, clearance: parsedFit.value, clearanceExpression: parsedFit.expression, joint, cornerRelief },
    };
  }, [
    document,
    tools,
    targets,
    style,
    countText,
    widthText,
    depthText,
    shoulderText,
    housingText,
    fitText,
    bones,
    diameterText,
    variables,
    parseCadValue,
  ]);

  const candidate = useMemo(() => {
    if ('error' in result) return null;
    if (step) return updatePartCut(document, step.id, result.change);
    return {
      ...document,
      revision: document.revision + 1,
      partCuts: [...(document.partCuts ?? []), { id: featureId, ...result.change }],
      // An ordered document lists every operation; a preview step missing from it would make the whole design invalid.
      ...(document.operationOrder && { operationOrder: [...document.operationOrder, featureId] }),
    };
  }, [document, result, step, featureId]);
  useDialogPreview(candidate, onPreview);
  const save = () => {
    if ('error' in result) return setError(result.error);
    onSave(result.change);
  };
  const name = (id: string) => cadPartReferenceName(document, id) ?? 'a removed part';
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
  const field = (label: string, value: string, set: (value: string) => void, placeholder: string, unit: string | null = lengthUnit) => (
    <label className="cad-part-cut-clearance">
      {label}
      <CadValueInput
        bare
        {...(unit === null && { unit: 'scalar' as const })}
        value={value}
        placeholder={placeholder}
        aria-label={label}
        spellCheck={false}
        onChange={event => {
          set(event.target.value);
          setError(null);
        }}
      />
      {unit}
    </label>
  );
  const styleHint = kStyles.find(option => option.value === style)!.hint;
  return (
    <FeatureDialog
      title="Joint"
      okLabel={step ? 'Save' : 'Join'}
      onOk={save}
      onCancel={onClose}
      className="cad-part-cut-dialog cad-joint-dialog">
      {box('tools', 'Tenon parts', tools, setTools)}
      {box('targets', 'Mortise parts', targets, setTargets)}
      <p className="cad-feature-hint">Joins where the parts meet: each tenon part’s end against a mortise part’s face.</p>
      <label>
        Joint style
        <select
          value={style}
          aria-label="Joint style"
          onChange={event => {
            styleChosen.current = true;
            setStyle(event.target.value as CadJointStyle);
          }}>
          {kStyles.map(option => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <p className="cad-feature-hint">{styleHint}</p>
      <fieldset>
        <legend>Size</legend>
        {field('Tabs', countText, setCountText, style === 'tabs' ? 'Auto' : '1', null)}
        {field('Width', widthText, setWidthText, 'Auto')}
        {field('Length', depthText, setDepthText, style === 'tabs' ? 'Through' : '⅔ of the part')}
        {field('Shoulder', shoulderText, setShoulderText, 'Auto')}
        {style === 'housed' && field('Housing', housingText, setHousingText, lengthText(kJointHousing))}
      </fieldset>
      <fieldset>
        <legend>Fit and CNC</legend>
        {field('Fit', fitText, setFitText, lengthText(Number(kDefaultFit)))}
        <label>
          <input type="checkbox" checked={bones} onChange={event => setBones(event.target.checked)} />
          Bone corners
        </label>
        {bones && field('Bit diameter', diameterText, setDiameterText, lengthText(plannedBit))}
      </fieldset>
      {error && (
        <p role="alert" className="cad-thickness-error">
          {error}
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
