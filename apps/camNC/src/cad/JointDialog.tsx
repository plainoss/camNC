import {
  cadPartReferenceName,
  cadPartReferenceOwner,
  kDefaultFingers,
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
import { useDesignUnits } from './designUnits';
import { FeatureDialog } from './FeatureDialog';
import { DialogValueField } from './DialogValueField';
import { useFitFields } from './useFitFields';
import { useDialogPreview } from './useDialogPreview';
import './partCutDialog.css';

/** Room left on each side of a tenon when the design has no fit variable: a glue fit. */
const kDefaultFit = 0.1;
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

/** How a style names its two part boxes and says where the parts have to meet. */
interface StyleText {
  value: CadJointStyle;
  label: string;
  hint: string;
  tools: string;
  targets: string;
  meet: string;
}
const kTenonParts = {
  tools: 'Tenon parts',
  targets: 'Mortise parts',
  meet: 'Joins where the parts meet: each tenon part’s end against a mortise part’s face.',
};
const kStyles: StyleText[] = [
  {
    value: 'tabs',
    label: 'Tabs and slots',
    hint: 'Tabs on the tenon part’s end through slots in the other part. Both are 2D profiles.',
    ...kTenonParts,
  },
  {
    value: 'tenon',
    label: 'Full-thickness tenon',
    hint: 'Edge shoulders only: the tenon is part of the rail’s outline, its mortise a pocket from the face it meets.',
    ...kTenonParts,
  },
  {
    value: 'flush',
    label: 'Flush tenon',
    hint: 'Shouldered down from the top face to half thickness, so the rail’s other face stays flush.',
    ...kTenonParts,
  },
  {
    value: 'housed',
    label: 'Housed tenon',
    hint: 'The whole rail end is let in a little, then the tenon goes deeper. Stops rails twisting and hides gaps.',
    ...kTenonParts,
  },
  {
    value: 'half',
    label: 'Half lap',
    hint: 'Each part loses half its height where the other crosses it, from opposite edges. Both parts are kept.',
    tools: 'Parts',
    targets: 'Crossing parts',
    meet: 'Draw the parts overlapping where they cross: the joint shares the overlap between them.',
  },
  {
    value: 'fingers',
    label: 'Finger joint',
    hint: 'Alternate fingers cut from both parts along the overlap. Both parts are kept.',
    tools: 'Parts',
    targets: 'Mating parts',
    meet: 'Draw the parts overlapping at the corner: the joint shares the overlap between them.',
  },
];
/** A half lap and a finger joint share the overlap rather than putting a tenon into a mortise. */
const isSplit = (style: CadJointStyle) => style === 'half' || style === 'fingers';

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
  const [tools, setTools] = useState<string[]>(step?.tools ?? (tool ? [tool] : []));
  const [targets, setTargets] = useState<string[]>(step?.targets ?? []);
  const [active, setActive] = useState<Box>(step || !tool ? 'tools' : 'targets');
  const saved = step?.joint;
  const [style, setStyle] = useState<CadJointStyle>(saved?.style ?? 'tabs');
  // A new joint picks its style from the first mortise part until a style is chosen.
  const styleChosen = useRef(!!saved);
  const text = (value: number | undefined) => (value === undefined ? '' : lengthText(value));
  const [countText, setCountText] = useState(saved?.countExpression ?? (saved?.count === undefined ? '' : String(saved.count)));
  const [widthText, setWidthText] = useState(text(saved?.width));
  const [depthText, setDepthText] = useState(text(saved?.depth));
  const [shoulderText, setShoulderText] = useState(text(saved?.shoulder));
  const [housingText, setHousingText] = useState(text(saved?.housing));
  const [error, setError] = useState<string | null>(null);
  const fitFields = useFitFields({ step, variables, label: 'Fit', defaultFit: kDefaultFit, onEdit: () => setError(null) });
  const styleText = kStyles.find(option => option.value === style)!;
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
    if (!tools.length || !targets.length)
      return {
        error: isSplit(style)
          ? `Pick at least one part, and one ${style === 'half' ? 'it crosses' : 'it meets at a corner'}.`
          : 'Pick at least one tenon part, and one mortise part it meets.',
      };
    const owner = (id: string) => cadPartReferenceOwner(document, id)?.id;
    if (tools.some(id => targets.some(target => owner(target) === owner(id))))
      return {
        error: isSplit(style)
          ? 'A part can’t be on both sides of one joint.'
          : 'A part can’t be both a tenon part and a mortise part of one joint.',
      };
    // A half lap or finger joint cuts both parts alike, so it joins whole parts, never one copy of a pattern.
    if (isSplit(style) && targets.some(id => owner(id) !== id))
      return { error: 'A half lap or finger joint can’t join a single copy. Pick the whole part, or use Boolean › Subtract.' };
    /** A blank field follows the parts; a filled one must be a positive length. */
    const optional = (value: string, label: string, unit: 'mm' | 'scalar' = 'mm', zero = false) => {
      if (!value.trim()) return { value: undefined, expression: undefined };
      const parsed = parseCadValue(value, { unit, variables });
      if ('error' in parsed) return { error: `${label}: ${parsed.error}` };
      if (zero ? parsed.value < 0 : !(parsed.value > 0))
        return { error: `${label} must be greater than ${zero ? 'or equal to ' : ''}zero.` };
      return { value: parsed.value, expression: parsed.expression };
    };
    // A half lap has no count; a finger joint's count is its fingers, at least two.
    const fingers = style === 'fingers';
    const counted = style !== 'half';
    const none = { value: undefined } as ReturnType<typeof optional>;
    const countLabel = fingers ? 'Fingers' : 'Tabs';
    const count = counted ? optional(countText, countLabel, 'scalar') : none;
    if ('error' in count) return { error: count.error! };
    if (count.value !== undefined && !(Number.isInteger(count.value) && count.value >= (fingers ? 2 : 1) && (fingers || count.value <= 50)))
      return { error: fingers ? 'Use a whole number of fingers, at least 2.' : 'Use a whole number of tabs, up to 50.' };
    // A half lap and a finger joint are sized by the overlap: the tenon sizes don't apply to them.
    const sized = !isSplit(style);
    const width = sized ? optional(widthText, 'Width') : none,
      depth = sized ? optional(depthText, 'Length') : none,
      shoulder = sized ? optional(shoulderText, 'Shoulder', 'mm', true) : none,
      housing = sized ? optional(housingText, 'Housing') : none;
    for (const field of [width, depth, shoulder, housing]) if ('error' in field) return { error: field.error! };
    if ('error' in fitFields.value) return { error: fitFields.value.error };
    const countExpression = count.expression;
    const joint: CadPartJoint = {
      style,
      ...(count.value !== undefined && { count: count.value, ...(countExpression && { countExpression }) }),
      ...(width.value !== undefined && { width: width.value }),
      ...(depth.value !== undefined && { depth: depth.value }),
      ...(shoulder.value !== undefined && { shoulder: shoulder.value }),
      ...(style === 'housed' && housing.value !== undefined && { housing: housing.value }),
    };
    return { change: { tools, targets, ...fitFields.value, joint } };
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
    fitFields.value,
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
    <DialogValueField
      label={label}
      value={value}
      placeholder={placeholder}
      unit={unit}
      onChange={next => {
        set(next);
        setError(null);
      }}
    />
  );
  return (
    <FeatureDialog
      title="Joint"
      okLabel={step ? 'Save' : 'Join'}
      onOk={save}
      onCancel={onClose}
      className="cad-part-cut-dialog cad-joint-dialog">
      {box('tools', styleText.tools, tools, setTools)}
      {box('targets', styleText.targets, targets, setTargets)}
      <p className="cad-feature-hint">{styleText.meet}</p>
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
      <p className="cad-feature-hint">{styleText.hint}</p>
      {/* A half lap is sized by the overlap alone; a finger joint only by its count. */}
      {style === 'fingers' ? (
        <fieldset>
          <legend>Size</legend>
          {field('Fingers', countText, setCountText, String(kDefaultFingers), null)}
        </fieldset>
      ) : (
        !isSplit(style) && (
          <fieldset>
            <legend>Size</legend>
            {field('Tabs', countText, setCountText, style === 'tabs' ? 'Auto' : '1', null)}
            {field('Width', widthText, setWidthText, 'Auto')}
            {field('Length', depthText, setDepthText, style === 'tabs' ? 'Through' : '⅔ of the part')}
            {field('Shoulder', shoulderText, setShoulderText, 'Auto')}
            {style === 'housed' && field('Housing', housingText, setHousingText, lengthText(kJointHousing))}
          </fieldset>
        )
      )}
      {fitFields.fieldset}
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
