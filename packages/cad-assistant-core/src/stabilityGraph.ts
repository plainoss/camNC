import {
  cadCopyName,
  cadDrawnOnSupports,
  cadFolderForPart,
  cadVariableScope,
  consumedTools,
  effectivePlacement,
  evaluatedPartCopy,
  isCadBody,
  type CadDocument,
  type CadPart,
  type CadPlacement,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
import { instanceKey, kRootFolderKey } from './stabilityDiffScope';
import { boxesTouch, hasBlindPinHoles, parsePartCutId, seatsInSketchCut, worldBoxOf, type WorldBox } from './stabilityGeometry';

const kFlushDrawOnTol = 0.05;
const kPinShelfGapMax = 4;

export interface BodyMeta {
  key: string;
  name: string;
  ownerPart: CadPart;
  copyId?: string;
  shape: EvaluatedCadPart;
  placement: CadPlacement;
  box: WorldBox;
  folderKey: string;
  touched: boolean;
}

export interface ConnectivityGraph {
  bodyMetas: BodyMeta[];
  metaByKey: Map<string, BodyMeta>;
  byFolder: Map<string, BodyMeta[]>;
  adj: Map<string, Set<string>>;
  constructionMemberKeys: Set<string>;
  unjoinedKeys: Set<string>;
}

export function cutHandleForReach(id: string, physical: CadDocument): string {
  const byPart = /^cut-parts:[^:]+:([^:#]+)(?::([^#]+))?(#\d+)?$/.exec(id);
  if (!byPart) return id;
  const [, toolId, copyId, piece = ''] = byPart;
  const tool = physical.parts.find(candidate => candidate.id === toolId);
  const index = copyId === undefined ? -1 : (tool?.copies ?? []).findIndex(copy => copy.id === copyId);
  return `${tool ? (index >= 0 ? cadCopyName(tool, index) : tool.name) : 'a part that is gone'}${piece}`;
}

export function evaluatedCutterMm(doc: CadDocument): number | undefined {
  const cutterVar = (doc.variables ?? []).find(v => !v.suppressed && /^cutter$/i.test(v.name));
  if (!cutterVar) return undefined;
  const entry = cadVariableScope(doc)[cutterVar.name];
  if (!entry || entry.kind === 'angle' || !Number.isFinite(entry.value)) return undefined;
  return entry.value;
}

export function countComponentsForKeys(keys: readonly string[], adj: ReadonlyMap<string, ReadonlySet<string>>): number {
  const visited = new Set<string>();
  let components = 0;
  for (const start of keys) {
    if (visited.has(start)) continue;
    components++;
    const queue = [start];
    visited.add(start);
    while (queue.length) {
      const cur = queue.shift()!;
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
  }
  return components;
}

export function buildConnectivityGraph(
  active: CadDocument,
  evalParts: readonly EvaluatedCadPart[],
  glueFree: boolean,
  isTouchedPart?: (partId: string) => boolean
): ConnectivityGraph {
  const consumed = consumedTools(active);
  const partById = new Map(active.parts.map(p => [p.id, p]));
  const evalByPartId = new Map(evalParts.map(p => [p.partId, p]));
  const cutStepById = new Map((active.partCuts ?? []).map(step => [step.id, step]));
  const supports = cadDrawnOnSupports(active);

  // Build unique physical instances directly from active.parts so identically named parts across folders never collide.
  const bodyMetas: BodyMeta[] = [];
  for (const part of active.parts) {
    if (!isCadBody(active, part) || consumed.has(part.id)) continue;
    const evalPart = evalByPartId.get(part.id);
    if (!evalPart?.outline.length) continue;
    const folderKey = cadFolderForPart(active, part.id)?.id ?? kRootFolderKey;
    const touched = isTouchedPart ? isTouchedPart(part.id) : true;
    const pushMeta = (key: string, name: string, shape: EvaluatedCadPart, placement: CadPlacement, copyId?: string) => {
      bodyMetas.push({
        key,
        name,
        ownerPart: part,
        ...(copyId !== undefined && { copyId }),
        shape,
        placement,
        box: worldBoxOf(shape, placement),
        folderKey,
        touched,
      });
    };

    const basePlacement = effectivePlacement(part, supports);
    if (basePlacement) pushMeta(instanceKey(part.id), part.name, evalPart, basePlacement);
    for (const [index, copy] of (part.copies ?? []).entries()) {
      if (!copy.placement) continue;
      const shape = evaluatedPartCopy(evalPart, copy);
      if (shape.outline.length) pushMeta(instanceKey(part.id, copy.id), cadCopyName(part, index), shape, copy.placement, copy.id);
    }
  }

  const metaByKey = new Map(bodyMetas.map(m => [m.key, m]));
  const adj = new Map<string, Set<string>>(bodyMetas.map(m => [m.key, new Set()]));
  const connect = (a: string, b: string) => {
    if (a === b || !adj.has(a) || !adj.has(b)) return;
    adj.get(a)!.add(b);
    adj.get(b)!.add(a);
  };

  const keysForPartRef = (partId: string, copyId?: string): string[] => {
    if (copyId) {
      const k = instanceKey(partId, copyId);
      return metaByKey.has(k) ? [k] : [];
    }
    const part = partById.get(partId);
    if (!part) return [];
    const keys: string[] = [];
    if (metaByKey.has(instanceKey(part.id))) keys.push(instanceKey(part.id));
    for (const copy of part.copies ?? []) {
      const k = instanceKey(part.id, copy.id);
      if (metaByKey.has(k)) keys.push(k);
    }
    return keys;
  };

  const constructionMemberKeys = new Set<string>();
  const suppressedFolders = new Set((active.folders ?? []).filter(f => f.suppressed).map(f => f.id));
  for (const plan of active.constructions ?? []) {
    if (plan.folderId && suppressedFolders.has(plan.folderId)) continue;
    const roleKey = new Map<string, string>();
    for (const member of plan.members) {
      const key = instanceKey(member.partId, member.copyId);
      constructionMemberKeys.add(key);
      if (metaByKey.has(key)) roleKey.set(member.role, key);
    }
    for (const conn of plan.connections) {
      const keys = conn.roles.map(r => roleKey.get(r)).filter((x): x is string => Boolean(x));
      for (let i = 0; i < keys.length; i++) {
        for (let j = i + 1; j < keys.length; j++) connect(keys[i]!, keys[j]!);
      }
    }
  }

  // 2D PartCut / Joint connections (preview-only solidCuts are intentionally excluded).
  for (const meta of bodyMetas) {
    for (const cut of meta.shape.cuts ?? []) {
      const parsed = parsePartCutId(cut.id);
      if (!parsed) continue;
      const step = cutStepById.get(parsed.stepId);
      if (step && !step.suppressed) {
        for (const toolKey of keysForPartRef(parsed.toolPartId, parsed.toolCopyId)) connect(meta.key, toolKey);
      }
    }
  }

  // Non-partCut mechanical/face connections.
  for (const meta of bodyMetas) {
    const { key, ownerPart, copyId, box } = meta;
    if (ownerPart.addTo) connect(key, instanceKey(ownerPart.addTo));
    if (!copyId && ownerPart.drawnOn && 'partId' in ownerPart.drawnOn.on && ownerPart.drawnOn.on.partId !== ownerPart.id) {
      const hostKey = instanceKey(ownerPart.drawnOn.on.partId, ownerPart.drawnOn.on.copyId);
      const hostMeta = metaByKey.get(hostKey);
      if (hostMeta) {
        const touchesHost = boxesTouch(box, hostMeta.box, 0.2);
        const isFlush = Math.abs(ownerPart.drawnOn.offset) <= kFlushDrawOnTol && touchesHost;
        const hasTurn = Boolean(ownerPart.moved && 'turn' in ownerPart.moved && ownerPart.moved.turn);
        // On glue-free requests, drawOn (even tilted) is not a mechanical joint; parts must use real joints or sketch dados.
        if (!glueFree && (isFlush || (hasTurn && touchesHost))) connect(key, hostKey);
      }
    }
  }

  const byFolder = new Map<string, BodyMeta[]>();
  for (const meta of bodyMetas) {
    const list = byFolder.get(meta.folderKey);
    if (list) list.push(meta);
    else byFolder.set(meta.folderKey, [meta]);
  }

  // Connect pin-supported shelves (e.g. cupboard() and pin-shelf bookcases) to their flanking pin-drilled side panels within the same folder.
  for (const members of byFolder.values()) {
    const pinSides = members.length >= 3 ? members.filter(m => hasBlindPinHoles(m.shape)) : [];
    if (pinSides.length < 2) continue;
    for (const shelf of members) {
      if (!(shelf.box.size[2] <= Math.min(shelf.box.size[0], shelf.box.size[1]) + 0.5)) continue;
      const shelfBottom = shelf.box.at[2];
      const shelfTop = shelfBottom + shelf.box.size[2];
      for (const axis of [0, 1] as const) {
        const depthAxis = axis === 0 ? 1 : 0;
        const shelfMin = shelf.box.at[axis];
        const shelfMax = shelfMin + shelf.box.size[axis];
        const shelfDepthMin = shelf.box.at[depthAxis];
        const shelfDepthMax = shelfDepthMin + shelf.box.size[depthAxis];
        const minDepthOverlap = Math.min(shelf.box.size[depthAxis], 20) * 0.5;
        let lowKey: string | undefined;
        let highKey: string | undefined;
        for (const side of pinSides) {
          if (side.key === shelf.key || side.box.size[2] <= side.box.size[axis] * 2) continue;
          if (side.box.at[2] > shelfBottom + 1 || side.box.at[2] + side.box.size[2] < shelfTop - 1) continue;
          const depthOverlap =
            Math.min(side.box.at[depthAxis] + side.box.size[depthAxis], shelfDepthMax) - Math.max(side.box.at[depthAxis], shelfDepthMin);
          if (depthOverlap < minDepthOverlap) continue;
          const gapLo = shelfMin - (side.box.at[axis] + side.box.size[axis]);
          const gapHi = side.box.at[axis] - shelfMax;
          if (gapLo >= -0.5 && gapLo <= kPinShelfGapMax) lowKey = side.key;
          if (gapHi >= -0.5 && gapHi <= kPinShelfGapMax) highKey = side.key;
        }
        if (lowKey && highKey) {
          connect(shelf.key, lowKey);
          connect(shelf.key, highKey);
          break;
        }
      }
    }
  }

  // Connect parts that physically seat inside a real 2D sketch pocket/through-slot/hole on any touching body (including cross-folder).
  for (let i = 0; i < bodyMetas.length; i++) {
    const a = bodyMetas[i]!;
    for (let j = 0; j < bodyMetas.length; j++) {
      if (i === j) continue;
      const b = bodyMetas[j]!;
      if (boxesTouch(a.box, b.box, 0.1) && seatsInSketchCut(a.shape, a.placement, b.shape, b.placement)) connect(a.key, b.key);
    }
  }

  const unjoinedKeys = new Set<string>();
  for (const members of byFolder.values()) {
    if (members.length < 2) continue;
    for (const member of members) {
      if ((adj.get(member.key)?.size ?? 0) === 0) unjoinedKeys.add(member.key);
    }
  }

  return { bodyMetas, metaByKey, byFolder, adj, constructionMemberKeys, unjoinedKeys };
}
