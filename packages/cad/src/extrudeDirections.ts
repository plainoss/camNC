import { cadDirectionVector } from './directions';
import { cadFaceFrame, cadPartEdge } from './drawnOn';
import { cadConnectorFrameById } from './mateConnectors';
import { CAD_IDENTITY_PLACEMENT, rotateVector, type Vec3 } from './placement';
import type { CadDiagnostic, CadDocument, CadDraft, CadPart } from './types';

const tidy = (value: number) => Math.round(value * 1e9) / 1e9 || 0;

/**
 * Each part extruded along a picked direction gets its `slant`: that direction in the part's own frame, as long as the
 * part's thickness. One whose direction lies in its sketch's plane, or is gone, is extruded square and says why.
 */
export function resolveExtrudeSlants(document: CadDocument): { document: CadDocument; diagnostics: CadDiagnostic[] } {
  if (!document.parts.some(part => part.direction || part.slant || part.drafts?.length || part.revolve?.axisEdge))
    return { document, diagnostics: [] };
  const diagnostics: CadDiagnostic[] = [];
  const square = (part: CadPart) => {
    if (!part.slant) return part;
    const { slant: _slant, ...rest } = part;
    return rest;
  };
  const parts = document.parts.map(part => withRevolveEdge(document, withDraftPlanes(document, slanted(part)), diagnostics));
  function slanted(part: CadPart): CadPart {
    if (!part.direction) return square(part);
    const problem = (message: string) => {
      diagnostics.push({ code: 'extrude-direction', severity: 'error', partId: part.id, message: `${part.name}: ${message}` });
      return square(part);
    };
    const world = cadDirectionVector(document, part.direction);
    if (!world) return problem('What it was extruded along is gone.');
    const [x, y, z, w] = (part.placement ?? CAD_IDENTITY_PLACEMENT).rotation;
    const local = rotateVector([-x, -y, -z, w], world);
    if (local[2] < 1e-6)
      return problem(
        Math.abs(local[2]) < 1e-6
          ? 'Extrude direction can’t be parallel to the profile it extrudes.'
          : 'Extrude direction points back through its sketch: flip it.'
      );
    const slant = local.map(value => tidy(value * part.thickness)) as Vec3;
    return part.slant && part.slant.every((value, axis) => value === slant[axis]) ? part : { ...part, slant };
  }
  return {
    document: parts.every((part, i) => part === document.parts[i]) ? document : { ...document, parts },
    diagnostics,
  };
}

/** Each Draft step's neutral plane, in the part's own frame as it's placed now; a plane that's gone is left out. */
function withDraftPlanes(document: CadDocument, part: CadPart): CadPart {
  if (!part.drafts?.length) return part;
  const { position, rotation } = part.placement ?? CAD_IDENTITY_PLACEMENT;
  const back = [-rotation[0], -rotation[1], -rotation[2], rotation[3]];
  const local = (point: Vec3): Vec3 =>
    rotateVector(back, [point[0] - position[0], point[1] - position[1], point[2] - position[2]]).map(tidy) as Vec3;
  const drafts = part.drafts.map((draft): CadDraft => {
    const frame =
      'connector' in draft.neutral
        ? cadConnectorFrameById(document, draft.neutral.connector)
        : (() => {
            const face = cadFaceFrame(document, draft.neutral.on);
            return 'error' in face ? null : { origin: face.anchor ?? face.origin, z: face.normal };
          })();
    const { plane: _plane, ...rest } = draft;
    if (!frame) return rest;
    const plane = { origin: local(frame.origin), normal: rotateVector(back, frame.z).map(tidy) as Vec3 };
    return JSON.stringify(plane) === JSON.stringify(draft.plane) ? draft : { ...rest, plane };
  });
  return drafts.every((draft, i) => draft === part.drafts![i]) ? part : { ...part, drafts };
}

/** A Revolve about a part's edge gets that edge in its sketch's coordinates, as the part is placed now. */
function withRevolveEdge(document: CadDocument, part: CadPart, diagnostics: CadDiagnostic[]): CadPart {
  const revolve = part.revolve;
  if (!revolve?.axisEdge) return part;
  const { axisLine: _line, ...rest } = revolve;
  const problem = (message: string) => {
    diagnostics.push({ code: 'revolve', severity: 'error', partId: part.id, message: `${part.name}: ${message}` });
    return { ...part, revolve: rest };
  };
  const edge = cadPartEdge(document, revolve.axisEdge);
  if ('error' in edge) return problem('Its revolve axis is gone.');
  const { position, rotation } = part.placement ?? CAD_IDENTITY_PLACEMENT;
  const back = [-rotation[0], -rotation[1], -rotation[2], rotation[3]];
  const local = (point: Vec3) => rotateVector(back, [point[0] - position[0], point[1] - position[1], point[2] - position[2]]);
  const [a, b] = [local(edge.a), local(edge.b)];
  if (Math.abs(a[2]) > 1e-6 || Math.abs(b[2]) > 1e-6) return problem('Its revolve axis must lie in the sketch’s plane.');
  const axisLine = { a: { x: tidy(a[0]), y: tidy(a[1]) }, b: { x: tidy(b[0]), y: tidy(b[1]) } };
  return JSON.stringify(axisLine) === JSON.stringify(revolve.axisLine) ? part : { ...part, revolve: { ...rest, axisLine } };
}
