import { cadFaceFrame, cadVariableScope, type CadDocument, type CadDrawnOn } from '@wbcnc/cad';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Box3, Vector3 } from 'three';
import type { SectionOffsetControl } from '@/viewport/SectionOffsetHandle';
import type { ModelFacePick, ViewRequest } from '@/viewport/ModelViewport';
import { instanceKey, type AssemblyModel } from './assemblyModel';
import { basePlaneViews, pickedPlaneFrame } from './basePlanes';
import { studioGeometry } from './studioGeometry';
import { useDesignUnits } from './designUnits';
import type { SectionPlane } from './sectionGeometry';
import type { SectionFilter, SectionFilterMode } from './sectionModel';

const kEmptyItems: string[] = [];

type Vec3 = [number, number, number];
export interface SectionFrame {
  origin: Vec3;
  normal: Vec3;
  x: Vec3;
  y: Vec3;
}
type Source = { kind: 'plane'; id: string } | { kind: 'face'; frame: SectionFrame; label: string; document: CadDocument };
interface State {
  source: Source | null;
  offset: string;
  flipped: boolean;
  mode: SectionFilterMode;
  items: string[];
  editing: boolean;
  picking: boolean;
  pickingItems: boolean;
}
interface SelectionHistory {
  selection: string;
  generation: number;
}

function trackSelection(history: SelectionHistory, selection: string) {
  if (history.selection !== selection) {
    history.selection = selection;
    history.generation++;
  }
  return history.generation;
}

function faceFrame(point: Vec3, normal: Vec3): SectionFrame {
  const n = new Vector3(...normal).normalize();
  const up = Math.abs(n.z) > 0.9 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1);
  const x = up.cross(n).normalize(),
    y = n.clone().cross(x).normalize();
  return { origin: point, normal: n.toArray(), x: x.toArray(), y: y.toArray() };
}

/** A section is temporary inspection state; no document, feature, history or CAM setting is changed. */
export function useStudioSection(
  document: CadDocument,
  model: AssemblyModel,
  frame: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  onViewRequest?: (request: Omit<ViewRequest, 'seq'>) => void,
  selectedPlane?: string | null,
  selectedFace?: Extract<CadDrawnOn['on'], { partId: string }> | null
) {
  const { parseCadValue, lengthText } = useDesignUnits(document.lengthUnit ?? 'mm');
  const [state, setState] = useState<State | null>(null);
  const [pickProblem, setPickProblem] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragInitial = useRef<string | null>(null);
  const dragScope = useRef<{ document: CadDocument; source: Source | null | undefined } | null>(null);
  const accepted = useRef<{ state: State; generation: number } | null>(null);
  const selection = JSON.stringify([selectedPlane ?? null, selectedFace ?? null]);
  const selectionHistory = useRef<SelectionHistory>({ selection, generation: 0 });
  useEffect(() => {
    // Deselecting and reselecting the same source is a fresh selection, even though its final value is unchanged.
    trackSelection(selectionHistory.current, selection);
  }, [selection]);
  const scope = useMemo(() => cadVariableScope(document), [document]);
  const source = state?.source;
  const sourceFrame = useMemo(() => {
    if (!source) return null;
    if (source.kind === 'plane') return pickedPlaneFrame(document, source.id);
    // A picked tessellated face has no persistent topology ID. Require a new pick after the design changes.
    return source.document === document ? source.frame : null;
  }, [source, document]);
  const offset = useMemo(
    () => parseCadValue(state?.offset ?? '0', { unit: 'mm', variables: scope }),
    [state?.offset, scope, parseCadValue]
  );
  const offsetProblem = 'error' in offset ? offset.error : null;
  const reason =
    pickProblem ??
    (!source
      ? 'Pick a plane or a planar face for the section.'
      : !sourceFrame
        ? 'The selected plane or face changed. Pick it again.'
        : offsetProblem);
  const active = state !== null,
    flipped = state?.flipped ?? false,
    editing = state?.editing ?? false,
    mode: SectionFilterMode = state?.mode ?? 'exclude',
    items = state?.items ?? kEmptyItems;
  const filter = useMemo<SectionFilter | undefined>(() => (active ? { mode, items } : undefined), [active, mode, items]);
  const plane = useMemo<SectionPlane | null>(() => {
    if (!active || !sourceFrame || 'error' in offset) return null;
    return {
      origin: sourceFrame.origin.map((value, axis) => value + sourceFrame.normal[axis]! * offset.value) as Vec3,
      normal: sourceFrame.normal.map(value => (flipped ? -value : value)) as Vec3,
    };
  }, [sourceFrame, offset, flipped, active]);
  const modelCenter = useMemo(() => {
    const box = new Box3(),
      point = new Vector3();
    for (const mesh of model.meshes)
      for (let i = 0; i < mesh.positions.length; i += 3) box.expandByPoint(point.fromArray(mesh.positions, i));
    return box.getCenter(point).toArray();
  }, [model.meshes]);
  const setOffset = (offset: string) => setState(previous => (previous ? { ...previous, offset } : previous));
  const moveOffset = (offset: number) => {
    if (Number.isFinite(offset)) setOffset(lengthText(offset));
  };
  const cancelDrag = () => {
    const initial = dragInitial.current;
    dragInitial.current = null;
    dragScope.current = null;
    setDragging(false);
    if (initial !== null) setOffset(initial);
  };
  const focus = () => frame.current?.focus({ preventScroll: true });
  const turnOff = () => {
    dragInitial.current = null;
    dragScope.current = null;
    setDragging(false);
    setState(null);
    setPickProblem(null);
    focus();
  };
  const start = () => {
    if (!enabled) return;
    const remembered = accepted.current;
    const generation = trackSelection(selectionHistory.current, selection);
    // Keep the accepted view through off/on, but honor a newly selected source for a fresh command.
    if (remembered && ((!selectedPlane && !selectedFace) || remembered.generation === generation)) {
      const source = remembered.state.source;
      const available = source?.kind === 'plane' ? !!pickedPlaneFrame(document, source.id) : source?.document === document;
      setState({ ...remembered.state, editing: true, picking: !available, pickingItems: false });
      setPickProblem(null);
      return;
    }
    let source: Source | null = selectedPlane && pickedPlaneFrame(document, selectedPlane) ? { kind: 'plane', id: selectedPlane } : null;
    if (!source && selectedFace) {
      const inspected = studioGeometry(document).document;
      const placement = model.placements.get(instanceKey(selectedFace));
      const placed = placement
        ? {
            ...inspected,
            parts: inspected.parts.map(part => {
              if (part.id !== selectedFace.partId) return part;
              // Preview/layout placements belong to the exact physical instance, including a mirrored copy.
              if (!selectedFace.copyId) return { ...part, placement };
              const copyId = selectedFace.copyId;
              // An Add body inherits its parent's copies without owning their entries. The displayed instance
              // already supplies its rigid placement; use a temporary copy so the same face resolver can read it.
              const copies = part.copies?.some(copy => copy.id === copyId)
                ? part.copies.map(copy => (copy.id === copyId ? { ...copy, placement } : copy))
                : [...(part.copies ?? []), { id: copyId, placement }];
              return { ...part, copies };
            }),
          }
        : inspected;
      const picked = cadFaceFrame(placed, selectedFace);
      if (!('error' in picked))
        source = {
          kind: 'face',
          // Through a point of the face itself, where the section's handle sits.
          frame: { ...picked, origin: picked.anchor ?? picked.origin },
          label: `${model.instances.find(item => item.partId === selectedFace.partId && item.copyId === selectedFace.copyId)?.name ?? 'Selected'} face`,
          document,
        };
    }
    setState({ source, offset: '0', flipped: false, mode: 'exclude', items: [], editing: true, picking: !source, pickingItems: false });
    setPickProblem(null);
  };
  const toggle = () => (state ? turnOff() : start());
  const pickPlane = (id: string) => {
    if (!state?.editing || !pickedPlaneFrame(document, id)) return false;
    setState({ ...state, source: { kind: 'plane', id }, picking: false, offset: '0', flipped: false });
    setPickProblem(null);
    return true;
  };
  // A plane picked in the Feature list while the panel is open is the section plane, as one clicked in the view is.
  const latestPick = useRef(pickPlane);
  latestPick.current = pickPlane;
  useEffect(() => {
    if (enabled && selectedPlane) latestPick.current(selectedPlane);
    // Only when the pick changes: opening the panel takes the plane already picked itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPlane]);
  const pickFace = (pick: ModelFacePick) => {
    if (!state?.editing || !state.picking) return;
    if (pick.sectionCap) return setPickProblem('Pick a model face rather than the temporary cut surface.');
    const instance = model.instances[pick.index];
    const point = pick.surfacePoint ?? pick.point;
    if (!instance || !point.every(Number.isFinite) || !pick.normal.every(Number.isFinite) || Math.hypot(...pick.normal) < 1e-9) return;
    setState({
      ...state,
      source: { kind: 'face', frame: faceFrame(point, pick.normal), label: `${instance.name} face`, document },
      offset: '0',
      flipped: false,
      picking: false,
    });
    setPickProblem(null);
  };
  const normal = () => {
    if (plane && sourceFrame) onViewRequest?.({ name: 'normal', direction: plane.normal, up: sourceFrame.y });
  };
  useEffect(() => {
    if (!enabled) {
      const initial = dragInitial.current;
      dragInitial.current = null;
      dragScope.current = null;
      setDragging(false);
      setState(previous =>
        previous ? { ...previous, offset: initial ?? previous.offset, editing: false, picking: false, pickingItems: false } : previous
      );
    }
  }, [enabled]);
  useEffect(() => {
    // A removed handle must release its preview latch before a late captured event can edit a different interaction.
    if (
      dragInitial.current === null ||
      (plane && editing && sourceFrame && dragScope.current?.document === document && dragScope.current.source === source)
    )
      return;
    const initial = dragInitial.current;
    const sameSource = dragScope.current?.source === source;
    const changedDocument = dragScope.current?.document !== document;
    dragInitial.current = null;
    dragScope.current = null;
    setDragging(false);
    if (sameSource && changedDocument) setState(previous => (previous ? { ...previous, offset: initial } : previous));
  }, [sourceFrame, source, document, plane, editing]);
  useEffect(() => {
    const host = frame.current?.closest('.cad-editor') ?? frame.current;
    if (!host || !enabled) return;
    const key = (event: Event) => {
      const keyboard = event as KeyboardEvent;
      if (keyboard.repeat || keyboard.ctrlKey || keyboard.metaKey || keyboard.altKey || keyboard.isComposing || keyboard.keyCode === 229)
        return;
      if (keyboard.key === 'Escape' && dragInitial.current !== null) {
        keyboard.preventDefault();
        keyboard.stopPropagation();
        cancelDrag();
        return;
      }
      if (
        event.target instanceof Element &&
        event.target.closest('input, textarea, select, [contenteditable="true"], dialog, [role="dialog"]')
      )
        return;
      if ((keyboard.shiftKey && keyboard.code === 'KeyX') || (!keyboard.shiftKey && keyboard.key.toLowerCase() === 'n' && state && plane)) {
        keyboard.preventDefault();
        keyboard.stopPropagation();
        if (keyboard.shiftKey) toggle();
        else normal();
      } else if (keyboard.key === 'Escape' && state?.editing) {
        keyboard.preventDefault();
        keyboard.stopPropagation();
        turnOff();
      }
    };
    host.addEventListener('keydown', key, true);
    return () => host.removeEventListener('keydown', key, true);
  });
  const options = basePlaneViews(document).map(plane => ({ id: plane.id, label: plane.label }));
  if (source?.kind === 'face') options.push({ id: 'picked-face', label: source.label });
  let control: SectionOffsetControl | null = null;
  if (state?.editing && plane && !('error' in offset)) {
    const normal = new Vector3(...plane.normal),
      center = new Vector3(...modelCenter);
    center.addScaledVector(
      normal,
      -center
        .clone()
        .sub(new Vector3(...plane.origin))
        .dot(normal)
    );
    control = {
      origin: center.toArray(),
      normal: plane.normal,
      offset: offset.value,
      factor: state.flipped ? -1 : 1,
      dragging,
      onStart: () => {
        dragInitial.current = state.offset;
        dragScope.current = { document, source };
        setDragging(true);
      },
      // Cancellation clears this ref synchronously; a late pointerup must not overwrite the restored text.
      onPreview: value => {
        if (dragInitial.current !== null) moveOffset(value);
      },
      onStep: delta =>
        setState(previous => {
          if (!previous) return previous;
          const current = parseCadValue(previous.offset, { unit: 'mm', variables: scope });
          return 'error' in current ? previous : { ...previous, offset: lengthText(current.value + delta) };
        }),
      onFinish: () => {
        dragInitial.current = null;
        dragScope.current = null;
        setDragging(false);
      },
      onCancel: cancelDrag,
    };
  }
  return {
    active: !!state,
    editing: !!state?.editing,
    picking: !!state?.editing && !!state?.picking,
    pickingItems: !!state?.editing && !!state?.pickingItems,
    sourceFrame,
    plane,
    filter,
    mode,
    items,
    reason,
    offsetProblem,
    offset: state?.offset ?? '0',
    flipped: state?.flipped ?? false,
    planes: options,
    planeId: source?.kind === 'plane' ? source.id : source ? 'picked-face' : null,
    start,
    toggle,
    turnOff,
    pickPlane,
    pickFace,
    normal,
    control,
    dragging,
    edit: () => {
      if (enabled) setState(previous => (previous ? { ...previous, editing: true, pickingItems: false } : previous));
    },
    pick: () => {
      setState(previous => (previous ? { ...previous, picking: true, pickingItems: false } : previous));
      setPickProblem(null);
      focus();
    },
    setMode: (nextMode: SectionFilterMode) => setState(previous => (previous ? { ...previous, mode: nextMode } : previous)),
    toggleItem: (key: string) =>
      setState(previous =>
        previous
          ? {
              ...previous,
              items: previous.items.includes(key) ? previous.items.filter(item => item !== key) : [...previous.items, key],
            }
          : previous
      ),
    removeItem: (key: string) =>
      setState(previous => (previous ? { ...previous, items: previous.items.filter(item => item !== key) } : previous)),
    setPickingItems: (next: boolean) => {
      setState(previous =>
        previous
          ? {
              ...previous,
              pickingItems: next,
              ...(next ? { picking: false } : {}),
            }
          : previous
      );
      if (next) setPickProblem(null);
    },
    selectPlane: (id: string) => {
      if (id !== 'picked-face') pickPlane(id);
    },
    setOffset,
    moveOffset,
    flip: () => setState(previous => (previous ? { ...previous, flipped: !previous.flipped } : previous)),
    confirm: () => {
      if (!reason && plane && state) {
        const kept = { ...state, editing: false, picking: false, pickingItems: false };
        accepted.current = { state: kept, generation: trackSelection(selectionHistory.current, selection) };
        setState(kept);
        focus();
      }
    },
  };
}
