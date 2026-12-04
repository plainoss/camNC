import { relieveOutlineCornersAt } from './cornerRelief';
import { polygonArea } from './geometry';
import { rotateVector, type Vec3 } from './placement';
import type { CadPartJoint, CadPlacement, CadPoint, EvaluatedCadCut, EvaluatedCadPart } from './types';

const kSquare = 1e-6;
/** How close a tenon part's end must come to the mortise part's face to count as meeting it, in mm. */
const kTouch = 1e-3;
/** Shoulder at each end of a meeting edge, in mm, before a short edge makes it smaller. */
export const kJointShoulder = 10;
/** How deep a housed tenon's whole rail section is let in, in mm. */
export const kJointHousing = 3;
/** A blind mortise is this much deeper than its tenon, in mm, so the tenon never bottoms out. */
const kBottomGap = 1;

const conjugate = ([x, y, z, w]: readonly number[]) => [-x!, -y!, -z!, w!];
const toWorld = (placement: CadPlacement, point: Vec3): Vec3 => {
  const turned = rotateVector(placement.rotation, point);
  return [turned[0] + placement.position[0], turned[1] + placement.position[1], turned[2] + placement.position[2]];
};
const toLocal = (placement: CadPlacement, point: Vec3): Vec3 =>
  rotateVector(conjugate(placement.rotation), [
    point[0] - placement.position[0],
    point[1] - placement.position[1],
    point[2] - placement.position[2],
  ]);

export type JointBox = [Vec3, Vec3];

/** The part's box in its own frame: its outline's extent, and its thickness. */
function box(part: EvaluatedCadPart): JointBox {
  const xs = part.outline.map(p => p.x),
    ys = part.outline.map(p => p.y);
  return [
    [Math.min(...xs), Math.min(...ys), 0],
    [Math.max(...xs), Math.max(...ys), part.thickness],
  ];
}

/** A box in one part's frame, seen in another's square to it. */
export function carryBox(from: CadPlacement, to: CadPlacement, [lo, hi]: JointBox): JointBox {
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map(i =>
    toLocal(to, toWorld(from, [i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]]))
  );
  return [
    [0, 1, 2].map(a => Math.min(...corners.map(c => c[a]!))) as Vec3,
    [0, 1, 2].map(a => Math.max(...corners.map(c => c[a]!))) as Vec3,
  ];
}

/**
 * Where a tenon part's end meets a mortise part's face, in the tenon part's sketch frame: the end lies along `axis`
 * at `at`, the mortise part lies on its `sign` side, and the two share the stretch `from`–`to` across it. `trim` when
 * the tenon part runs into the mortise part and has to be cut back to its face first. `thickness`: the mortise part's.
 */
export interface JointContact {
  axis: 0 | 1;
  sign: 1 | -1;
  at: number;
  from: number;
  to: number;
  thickness: number;
  trim: boolean;
}

const contactKey = (contact: JointContact) =>
  [contact.axis, contact.sign, contact.at, contact.from, contact.to, contact.thickness, contact.trim]
    .map(value => (typeof value === 'number' ? Math.round(value * 1e4) / 1e4 : value))
    .join(':');

/**
 * Where `tenon` meets `mortise`, as placed: the mortise part's face square across the tenon part's sketch plane, with
 * the tenon part's end on that face or running into the mortise part. None when they don't meet that way, such as two
 * boards lying flat on each other, or one passing right through the other.
 */
export function jointContact(
  tenon: EvaluatedCadPart,
  tenonAt: CadPlacement,
  mortise: EvaluatedCadPart,
  mortiseAt: CadPlacement
): JointContact | null {
  const normal = rotateVector(conjugate(tenonAt.rotation), rotateVector(mortiseAt.rotation, [0, 0, 1]));
  if (Math.abs(normal[2]) > kSquare) return null;
  const axis = Math.abs(Math.abs(normal[0]) - 1) < kSquare ? 0 : Math.abs(Math.abs(normal[1]) - 1) < kSquare ? 1 : null;
  if (axis === null) return null;
  const across = axis === 0 ? 1 : 0;
  const [mlo, mhi] = carryBox(mortiseAt, tenonAt, box(mortise));
  const [tlo, thi] = box(tenon);
  const from = Math.max(tlo[across], mlo[across]),
    to = Math.min(thi[across], mhi[across]);
  if (to - from < kTouch) return null;
  if (Math.min(tenon.thickness, mhi[2]) - Math.max(0, mlo[2]) < kTouch) return null;
  const thickness = mhi[axis] - mlo[axis];
  const meet = (sign: 1 | -1, at: number, trim: boolean): JointContact => ({ axis, sign, at, from, to, thickness, trim });
  if (Math.abs(thi[axis] - mlo[axis]) < kTouch) return meet(1, mlo[axis], false);
  if (Math.abs(tlo[axis] - mhi[axis]) < kTouch) return meet(-1, mhi[axis], false);
  // Drawn running into the mortise part: cut back to its face, then the tenon goes back in.
  if (thi[axis] > mlo[axis] && thi[axis] <= mhi[axis] + kTouch && tlo[axis] < mlo[axis] - kTouch) return meet(1, mlo[axis], true);
  if (tlo[axis] < mhi[axis] && tlo[axis] >= mlo[axis] - kTouch && thi[axis] > mhi[axis] + kTouch) return meet(-1, mhi[axis], true);
  return null;
}

/** The same contact on the mirror image of the part, whose sketch frame is flipped across x = 0. */
export function mirroredContact(contact: JointContact): JointContact {
  return contact.axis === 0
    ? { ...contact, at: -contact.at, sign: contact.sign === 1 ? -1 : 1 }
    : { ...contact, from: -contact.to, to: -contact.from };
}

export const mirroredBox = ([lo, hi]: JointBox): JointBox => [
  [-hi[0], lo[1], lo[2]],
  [-lo[0], hi[1], hi[2]],
];

/** One stretch of the tenon part's end where it meets, and the tabs along it, as [from, to] across the end. */
interface JointSegment {
  lo: number;
  hi: number;
  tabs: [number, number][];
}
/** How a joint is laid out at one contact. Depths are measured in from the mortise part's face. */
export interface JointLayout {
  contact: JointContact;
  segments: JointSegment[];
  /** How far the tenon reaches in. */
  depth: number;
  /** How deep its mortise goes: through, or a little deeper than the tenon. */
  mortiseDepth: number;
  /** A housed tenon's whole section is let in this deep first. */
  housing: number;
  /** Heights of the tenon in the tenon part's thickness. */
  z: [number, number];
}

/** The depths a joint uses at a mortise part `thickness` thick, or why it can't be made. */
export function jointDepths(
  joint: CadPartJoint,
  thickness: number,
  tenonThickness: number,
  clearance: number
): { depth: number; mortiseDepth: number; housing: number; z: [number, number] } | { error: string } {
  const depth = Math.min(thickness, joint.depth ?? (joint.style === 'tabs' ? thickness : Math.round((thickness * 20) / 3) / 10));
  if (!(depth > 0)) return { error: 'A tenon needs a length greater than zero.' };
  const through = depth >= thickness - kSquare;
  const gap = through ? 0 : Math.max(0, Math.min(kBottomGap, thickness - depth - clearance - kBottomGap));
  const housing = joint.style === 'housed' ? (joint.housing ?? kJointHousing) : 0;
  if (housing && !(housing > 0 && housing < depth - kSquare))
    return { error: `A housing must be shallower than the tenon's ${+depth.toFixed(2)} mm length.` };
  return {
    depth,
    mortiseDepth: through ? thickness : depth + gap,
    housing,
    z: joint.style === 'flush' ? [0, tenonThickness / 2] : [0, tenonThickness],
  };
}

/** The tabs along one stretch `lo`–`hi` of an end, or why they don't fit. */
export function jointTabs(joint: CadPartJoint, lo: number, hi: number): [number, number][] | { error: string } {
  const length = hi - lo;
  const shoulder = joint.shoulder ?? Math.min(kJointShoulder, length / 4);
  const count = joint.count ?? (joint.style === 'tabs' ? (length < 120 ? 1 : length < 240 ? 2 : 3) : 1);
  const room = length - 2 * shoulder;
  const width = joint.width ?? (count === 1 ? room : room / (2 * count - 1));
  if (!(width > kSquare) || count * width > room + kSquare)
    return { error: `${count === 1 ? 'A tab' : `${count} tabs`} ${+width.toFixed(2)} mm wide don't fit along ${+length.toFixed(2)} mm.` };
  const gap = count > 1 ? (room - count * width) / (count - 1) : 0;
  const start = count === 1 ? lo + (length - width) / 2 : lo + shoulder;
  return Array.from({ length: count }, (_, i) => [start + i * (width + gap), start + i * (width + gap) + width] as [number, number]);
}

/** A loop cut back to the side of the line `axis` = `at` away from `sign`. */
function clipped(loop: CadPoint[], axis: 0 | 1, at: number, sign: 1 | -1): CadPoint[] {
  const coordinate = (p: CadPoint) => (axis === 0 ? p.x : p.y);
  const inside = (p: CadPoint) => sign * (coordinate(p) - at) <= kSquare;
  const out: CadPoint[] = [];
  loop.forEach((p, i) => {
    const q = loop[(i + 1) % loop.length]!;
    if (inside(p)) out.push(p);
    if (inside(p) !== inside(q)) {
      const t = (at - coordinate(p)) / (coordinate(q) - coordinate(p));
      out.push(axis === 0 ? { x: at, y: p.y + t * (q.y - p.y) } : { x: p.x + t * (q.x - p.x), y: at });
    }
  });
  return out.length >= 3 && Math.abs(polygonArea(out)) > kSquare ? out : [];
}

const point = (axis: 0 | 1, along: number, across: number): CadPoint => (axis === 0 ? { x: along, y: across } : { x: across, y: along });
const deduped = (loop: CadPoint[]) =>
  loop.filter((p, i) => {
    const q = loop[(i + 1) % loop.length]!;
    return Math.hypot(p.x - q.x, p.y - q.y) > kSquare;
  });

/**
 * The tenon part with its joints drawn into its outline: cut back to each mortise part's face where it ran in, then
 * tabs, a tenon or a housed section standing out from that end, with a bone in each inside corner they make when
 * `relief` gives a bit. A flush tenon is shouldered down from the top face with a pocket. `layouts`: one per contact,
 * for the mortises; `problems`: the contacts that got no joint, and why.
 */
export function shapeTenonPart(
  part: EvaluatedCadPart,
  contacts: JointContact[],
  joint: CadPartJoint,
  options: { clearance: number; relief?: number; cutId: string }
): { part: EvaluatedCadPart; layouts: Map<string, JointLayout>; problems: string[] } {
  const counterclockwise = polygonArea(part.outline) > 0;
  let outline = counterclockwise ? part.outline : [...part.outline].reverse();
  let holes = part.holes;
  const problems: string[] = [];
  const unique = [...new Map(contacts.map(contact => [contactKey(contact), contact])).values()];
  for (const contact of unique.filter(contact => contact.trim)) {
    outline = clipped(outline, contact.axis, contact.at, contact.sign);
    holes = holes.map(hole => clipped(hole, contact.axis, contact.at, contact.sign)).filter(hole => hole.length);
  }
  if (!outline.length) return { part, layouts: new Map(), problems: ['Nothing is left of it in front of the face it meets.'] };
  const layouts = new Map<string, JointLayout>();
  // Each edge on a contact's line, with what stands out of it.
  const features = new Map<number, { layout: JointLayout; segment: JointSegment }[]>();
  for (const contact of unique) {
    const depths = jointDepths(joint, contact.thickness, part.thickness, options.clearance);
    if ('error' in depths) {
      problems.push(depths.error);
      continue;
    }
    const layout: JointLayout = { contact, segments: [], ...depths };
    const along = (p: CadPoint) => (contact.axis === 0 ? p.x : p.y),
      across = (p: CadPoint) => (contact.axis === 0 ? p.y : p.x);
    outline.forEach((p, i) => {
      const q = outline[(i + 1) % outline.length]!;
      if (Math.abs(along(p) - contact.at) > kTouch || Math.abs(along(q) - contact.at) > kTouch) return;
      const lo = Math.max(Math.min(across(p), across(q)), contact.from),
        hi = Math.min(Math.max(across(p), across(q)), contact.to);
      if (hi - lo < kTouch) return;
      const tabs = jointTabs(joint, lo, hi);
      if ('error' in tabs) return problems.push(tabs.error);
      const segment = { lo, hi, tabs };
      layout.segments.push(segment);
      features.set(i, [...(features.get(i) ?? []), { layout, segment }]);
    });
    if (layout.segments.length) layouts.set(contactKey(contact), layout);
  }
  const corners: CadPoint[] = [];
  const shaped: CadPoint[] = [];
  outline.forEach((p, i) => {
    shaped.push(p);
    const q = outline[(i + 1) % outline.length]!;
    const here = features.get(i);
    if (!here) return;
    for (const { layout, segment } of here) {
      const { axis, sign, at } = layout.contact;
      const forward = (axis === 0 ? q.y - p.y : q.x - p.x) > 0;
      const ordered = <T>(items: T[]) => (forward ? items : [...items].reverse());
      const span = (lo: number, hi: number): [number, number] => (forward ? [lo, hi] : [hi, lo]);
      const added: CadPoint[] = [];
      const base = at + sign * layout.housing;
      const [first, last] = span(segment.lo, segment.hi);
      if (layout.housing) added.push(point(axis, at, first), point(axis, base, first));
      for (const [lo, hi] of ordered(segment.tabs)) {
        const [enter, leave] = span(lo, hi);
        const end = at + sign * layout.depth;
        added.push(point(axis, base, enter), point(axis, end, enter), point(axis, end, leave), point(axis, base, leave));
      }
      if (layout.housing) added.push(point(axis, base, last), point(axis, at, last));
      shaped.push(...added);
      corners.push(...added);
    }
  });
  let next = deduped(shaped);
  if (options.relief) next = relieveOutlineCornersAt(next, options.relief, corners).points;
  if (!counterclockwise) next.reverse();
  // A flush tenon is shouldered down from the top face, leaving its lower half standing.
  const pockets: EvaluatedCadCut[] =
    joint.style !== 'flush'
      ? []
      : [...layouts.values()].flatMap(layout =>
          layout.segments.flatMap(segment =>
            segment.tabs.map(([lo, hi], index) => {
              const { axis, sign, at } = layout.contact;
              // Past the tab's end and sides, so the bit runs off the part there.
              const ends = [at, at + sign * (layout.depth + kBottomGap)].sort((a, b) => a - b) as [number, number];
              const corners = [point(axis, ends[0], lo - kBottomGap), point(axis, ends[1], hi + kBottomGap)];
              const [x0, x1] = [corners[0]!.x, corners[1]!.x].sort((a, b) => a - b) as [number, number],
                [y0, y1] = [corners[0]!.y, corners[1]!.y].sort((a, b) => a - b) as [number, number];
              const id = `${options.cutId}:flush:${layout.contact.axis}${layout.contact.sign}:${Math.round(segment.lo * 1e3)}#${index}`;
              return {
                id,
                regionId: id,
                side: 'top' as const,
                from: 0,
                to: part.thickness - layout.z[1],
                through: false,
                outline: [
                  { x: x0, y: y0 },
                  { x: x1, y: y0 },
                  { x: x1, y: y1 },
                  { x: x0, y: y1 },
                ],
                islands: [],
              };
            })
          )
        );
  const holeLoops = part.loops.filter(loop => loop.kind === 'hole');
  return {
    part: {
      ...part,
      outline: next,
      holes,
      loops: part.loops.flatMap(loop =>
        loop.kind === 'outer'
          ? [{ ...loop, points: next }]
          : holes[holeLoops.indexOf(loop)]
            ? [{ ...loop, points: holes[holeLoops.indexOf(loop)]! }]
            : []
      ),
      ...((part.cuts || pockets.length) && { cuts: [...(part.cuts ?? []), ...pockets] }),
    },
    layouts,
    problems,
  };
}

/** What a laid-out joint fills in the mortise part, as boxes in the tenon part's frame: its tabs, and a housing. */
export function jointMortiseBoxes(layout: JointLayout, tenonThickness: number): JointBox[] {
  const { axis, sign, at } = layout.contact;
  const box = (depth: number, lo: number, hi: number, z: [number, number]): JointBox => {
    const [a0, a1] = [at, at + sign * depth].sort((a, b) => a - b) as [number, number];
    return axis === 0
      ? [
          [a0, lo, z[0]],
          [a1, hi, z[1]],
        ]
      : [
          [lo, a0, z[0]],
          [hi, a1, z[1]],
        ];
  };
  return layout.segments.flatMap(segment => [
    ...(layout.housing ? [box(layout.housing, segment.lo, segment.hi, [0, tenonThickness])] : []),
    ...segment.tabs.map(([lo, hi]) => box(layout.mortiseDepth, lo, hi, layout.z)),
  ]);
}

export const jointContactKey = contactKey;

const kStyles = ['tabs', 'tenon', 'flush', 'housed', 'half', 'fingers'];

/** Why a saved joint setting is invalid, or null. */
export function partJointIssue(value: unknown): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Invalid joint.';
  const joint = value as Record<string, unknown>;
  if (Object.keys(joint).some(key => !['style', 'count', 'countExpression', 'width', 'depth', 'shoulder', 'housing'].includes(key)))
    return 'Invalid joint.';
  if (joint.countExpression !== undefined && (typeof joint.countExpression !== 'string' || joint.count === undefined))
    return 'Invalid joint.';
  if (!kStyles.includes(joint.style as string)) return 'Invalid joint style.';
  if (joint.style === 'fingers' && joint.count !== undefined && !(Number.isInteger(joint.count) && (joint.count as number) >= 2))
    return 'A finger joint needs a whole number of fingers, at least 2.';
  if (
    joint.style !== 'fingers' &&
    joint.count !== undefined &&
    !(Number.isInteger(joint.count) && (joint.count as number) >= 1 && (joint.count as number) <= 50)
  )
    return 'A joint needs a whole number of tabs, at least 1.';
  // A half lap and a finger joint are sized by the overlap alone: only a finger joint's count says anything more.
  if (
    (joint.style === 'half' || joint.style === 'fingers') &&
    Object.keys(joint).some(key => !['style', 'count', 'countExpression'].includes(key))
  )
    return `A ${joint.style === 'half' ? 'half lap' : 'finger joint'} has no ${Object.keys(joint).find(key => !['style', 'count', 'countExpression'].includes(key))}.`;
  if (joint.style === 'half' && joint.count !== undefined) return 'A half lap has no count.';
  for (const key of ['width', 'depth', 'housing'] as const)
    if (joint[key] !== undefined && !(typeof joint[key] === 'number' && Number.isFinite(joint[key]) && joint[key] > 0))
      return `A joint's ${key} must be greater than zero.`;
  if (joint.shoulder !== undefined && !(typeof joint.shoulder === 'number' && Number.isFinite(joint.shoulder) && joint.shoulder >= 0))
    return "A joint's shoulder can't be less than nothing.";
  return null;
}

/** The styles that cut alternate segments out of both parts where they overlap, rather than a tenon into a mortise. */
export const isSplitJoint = (joint: CadPartJoint | undefined): joint is CadPartJoint & { style: 'half' | 'fingers' } =>
  joint?.style === 'half' || joint?.style === 'fingers';

/** Fingers a finger joint has when its count is left out. */
export const kDefaultFingers = 5;

/** How many segments a half lap or finger joint alternates along the overlap. */
export const splitJointSegments = (joint: CadPartJoint & { style: 'half' | 'fingers' }) =>
  joint.style === 'half' ? 2 : (joint.count ?? kDefaultFingers);
