import { useDesignUnits } from './designUnits';
import { filteredFeatureRows, useFeatureFilter } from './featureFilter';
import { FeatureDependenciesPanel, FeatureFilterBox } from './FeatureListTools';
import { cadFolderSteps, cadVariableValues, designSteps, moveCadFolder, type CadDocument, type DesignStep } from '@wbcnc/cad';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { DragEvent, KeyboardEvent, MouseEvent } from 'react';
import { dialogFailingNow, pendingProblemNow, subscribeDialogFailing, subscribePendingProblem } from './pendingProblem';
import { kBasePlanes } from './basePlanes';
import { PartRowMenu } from './PartRowMenu';
import { formatCadValue } from './valueExpressions';
import { useFolderControls } from './FolderControls';
import { RollbackBar } from './RollbackBar';
import { kListEnd, kPlaneDrop, useStepDrop, type StepDropCheck } from './stepDrop';
import { folderFeatureEntries, folderOfFeature, type ListedFeatureEntry } from './folderFeatureEntries';
import { DefaultGeometryList, Eye, FeatureContextMenu, FeatureRenameInput, RollbackBarMenu, kIcons, menuItems } from './featureListMenu';
import type { FeatureAction, FeatureEntry } from './featureListMenu';
import './featureList.css';

export type { FeatureAction, FeatureEntry } from './featureListMenu';

type FeatureListProps = {
  document: CadDocument;
  selectedPartId: string | null;
  initialSelection?: string;
  rollback?: string | null;
  selectedPlane?: string | null;
  preview?: CadDocument;
  reorderDrop?: StepDropCheck;
  pending?: { kind: 'sketch' | 'fillet' | 'copy' | 'partCut'; label: string };
  onSelect: (entry: FeatureEntry) => void;
  onAction: (entry: FeatureEntry, action: FeatureAction) => void;
  /** A step's new name, typed in place of its row. It names that feature only, never the part it makes. */
  onRename: (step: DesignStep, name: string) => void;
  onRollTo?: (stepId: string | null) => void;
  onReorder?: (stepId: string, beforeStepId: string) => void;
  onHover?: (entry: FeatureEntry | null) => void;
  onPickPlane?: (plane: string) => void;
  shown?: (id: string) => boolean;
  onToggleShown?: (id: string) => void;
  onNewSketch?: (plane: string) => void;
  /** Why each part, by id, wasn't built from its solved sketch, as its last check found: its Extrude shows as broken. */
  featureProblems?: Readonly<Record<string, string>>;
  onChange?: (document: CadDocument) => void;
};

const brokenMessage = (step: DesignStep) =>
  step.broken === 'is not fully defined' ? `${step.label} ${step.broken}` : `${step.label} did not regenerate properly: ${step.broken}`;
const keyOf = (entry: ListedFeatureEntry) => (entry.kind === 'step' ? entry.step.id : entry.id);
const visibilityId = (entry: FeatureEntry) =>
  entry.kind === 'plane' ? entry.id : entry.kind === 'step' && entry.step.kind === 'sketch' ? entry.step.id : null;
const isContextMenuKey = (event: KeyboardEvent) => event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(' ') || undefined;
const startDrag = (event: DragEvent, type: string, value: string) => {
  event.dataTransfer.setData(type, value);
  event.dataTransfer.effectAllowed = 'move';
};
const [kStepDrag, kFolderDrag] = ['text/x-cad-step', 'text/x-cad-folder'] as const;

/**
 * The design's features as one list, as it's built: its variables (`#name = value`), then each step. Click a row to
 * select it, double-click it to edit it, and right-click it for what else can be done with it.
 */
export function FeatureList(props: FeatureListProps) {
  const { document, selectedPartId, initialSelection, onSelect, onAction, onRename, rollback, onRollTo, onReorder } = props;
  const { reorderDrop, onHover, selectedPlane, onPickPlane, shown, featureProblems, onToggleShown, onNewSketch, onChange, preview } = props;
  const { formatLength, lengthUnit } = useDesignUnits();
  const { scope } = cadVariableValues(document);
  const variableOff = (id: string) => !!document.variables?.find(v => v.id === id)?.suppressed;
  const pendingProblem = useSyncExternalStore(subscribePendingProblem, pendingProblemNow);
  const previewed = useMemo(() => (preview && preview !== document ? designSteps(preview) : null), [preview, document]);
  const dialogFailing = useSyncExternalStore(subscribeDialogFailing, dialogFailingNow);
  const rawEntries = folderFeatureEntries(document);
  // A new step whose dialog can't make it yet, as a Split with nothing picked, is listed by its dialog's title, marked.
  const splitPending =
    dialogFailing?.title.startsWith('Split ') && !rawEntries.some(e => e.kind === 'step' && e.step.label === dialogFailing.title)
      ? { kind: 'split' as const, label: dialogFailing.title }
      : undefined;
  const pending = props.pending ?? splitPending;
  const pendingShown = pendingProblem ?? (pending && dialogFailing?.title === pending.label ? dialogFailing.message : null);
  const pendingFail = pending && pendingShown ? `${pending.label} did not regenerate properly: ${pendingShown}` : undefined;
  const entries = rawEntries.map(entry => {
    if (entry.kind !== 'step' || entry.step.broken || entry.step.suppressed) return entry;
    // The step an open dialog is setting fails as its title says.
    const fromDialog = dialogFailing?.title === entry.step.label ? dialogFailing.message : undefined;
    // An extrude that wasn't built says why, and its sketch says when it isn't fully defined.
    const checkKey = entry.step.kind === 'extrude' ? entry.step.partId : entry.step.kind === 'sketch' ? entry.step.id : '';
    const broken =
      fromDialog ?? previewed?.find(s => s.id === entry.step.id)?.broken ?? (checkKey ? featureProblems?.[checkKey] : undefined);
    return broken ? { ...entry, step: { ...entry.step, broken } } : entry;
  });
  const [selectedEntry, setSelectedEntry] = useState<string | null>(initialSelection ?? null);
  const folders = useFolderControls({ document, onChange, onRollTo, selectedPartId });
  const select = (entry: FeatureEntry) => {
    setSelectedEntry(keyOf(entry));
    onSelect(entry);
  };
  const [menu, setMenu] = useState<{ entry: FeatureEntry; x: number; y: number } | null>(null);
  const [planeMenu, setPlaneMenu] = useState<{ plane: string; name: string; x: number; y: number } | null>(null);
  const closePlaneMenu = useCallback(() => setPlaneMenu(null), []);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [depsOf, setDepsOf] = useState<string | null>(null);
  const [barMenu, setBarMenu] = useState<{ x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>('[role=menuitem]:not([aria-disabled])')?.focus();
    const close = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(null);
    };
    window.addEventListener('pointerdown', close, true);
    return () => window.removeEventListener('pointerdown', close, true);
  }, [menu]);
  const label = (entry: ListedFeatureEntry) => {
    if (entry.kind === 'folder') return document.folders!.find(f => f.id === entry.id)!.name;
    if (entry.kind === 'step') return entry.step.label;
    if (entry.kind === 'plane') return document.planes!.find(c => c.id === entry.id)!.name;
    if (entry.kind === 'connector') return document.mateConnectors!.find(c => c.id === entry.id)!.name;
    const v = document.variables!.find(c => c.id === entry.id)!;
    const r = scope[v.name];
    const unit = r?.kind === 'length' ? ` ${lengthUnit}` : r?.kind === 'angle' ? ' deg' : '';
    return `#${v.name} = ${r ? `${r.kind === 'length' ? formatLength(r.value) : formatCadValue(r.value)}${unit}` : v.expression}`;
  };
  const rollbackAt = rollback ? entries.findIndex(e => keyOf(e) === rollback) : -1;
  const inFolder = (entry: FeatureEntry) => entry.kind === 'step' && !!document.folders?.some(f => f.partIds.includes(entry.step.partId));
  /** The name of the sketch an extrude row is made from, its own or the one it shares. */
  const sketchOf = (entry: FeatureEntry) => {
    if (entry.kind !== 'step') return undefined;
    const owner = document.parts.find(p => p.id === entry.step.partId)?.sketchOf ?? entry.step.partId;
    const row = entries.find(o => o.kind === 'step' && o.step.kind === 'sketch' && o.step.partId === owner);
    return row?.kind === 'step' ? row.step.label : undefined;
  };
  const stepIds = entries.flatMap(e => (e.kind === 'step' ? [e.step.id] : []));
  /** Rolls to just after the entry at an index; past the last step is the end. */
  const rollToIndex = (index: number) => {
    const e = entries[index];
    if (onRollTo && e?.kind === 'step') onRollTo(e.step.id === stepIds.at(-1) ? null : e.step.id);
  };
  const open = (entry: FeatureEntry, event: MouseEvent) => {
    event.preventDefault();
    select(entry);
    setMenu({ entry, x: event.clientX, y: event.clientY });
  };
  const stepDrop = useStepDrop(reorderDrop);
  /** The row a line is drawn at while a step is dragged: the folder's own when it lands just ahead of the folder or in it, closed. */
  const dropRow = (index: number) => {
    const entry = entries[index];
    if (!entry || entry.kind === 'folder') return entry && keyOf(entry);
    const folder = document.folders?.find(c => c.id === folderOfFeature(document, entry));
    const dragged = entries.find(c => c.kind === 'step' && c.step.id === stepDrop.drop?.stepId);
    // The folder's variables and planes come before its steps, so the first step needn't follow the folder's row.
    const first = !entries.slice(0, index).some(c => c.kind === 'step' && folderOfFeature(document, c) === folder?.id);
    return folder && (folder.collapsed || (first && (!dragged || folderOfFeature(document, dragged) !== folder.id)))
      ? folder.id
      : keyOf(entry);
  };
  const dropBefore = stepDrop.drop?.before ? dropRow(entries.findIndex(e => keyOf(e) === stepDrop.drop!.before)) : undefined;
  const dropClass = (rowKey: string) =>
    cx(
      rowKey === dropBefore && 'cad-feature-drop-before',
      stepDrop.drop?.error && stepDrop.drop.onto === rowKey && 'cad-feature-drop-refused'
    );
  const brokenCount = entries.filter(e => e.kind === 'step' && e.step.broken).length;
  const brokenLabel = `${brokenCount} with errors`;
  // What the filter above the list keeps; null keeps everything. Rows it drops are shown as "…".
  const visible = filteredFeatureRows(
    document,
    entries.map(entry => ({
      key: keyOf(entry),
      kind: entry.kind,
      label: label(entry),
      ...(entry.kind === 'step' && { step: entry.step }),
      ...(entry.kind === 'variable' && { variable: document.variables!.find(c => c.id === entry.id)!.name }),
      ...(entry.kind !== 'folder' && {
        folder: document.folders?.find(f => f.id === folderOfFeature(document, entry))?.name,
        shown: visibilityId(entry) ? shown?.(visibilityId(entry)!) !== false : undefined,
      }),
    })),
    useFeatureFilter()
  );
  const labelOf = (rowKey: string) => {
    const e = entries.find(c => keyOf(c) === rowKey);
    return e ? label(e) : rowKey;
  };
  // The count takes in the default geometry listed above the features: the origin, when shown, and the base planes.
  const defaultRows = onPickPlane || onToggleShown ? (onToggleShown ? 1 : 0) + kBasePlanes.length : 0;
  const featureTotal = entries.filter(e => e.kind !== 'folder').length;
  const countText = visible
    ? `${entries.filter(e => e.kind !== 'folder' && visible.has(keyOf(e))).length} of ${defaultRows + featureTotal}`
    : defaultRows + featureTotal;
  const moveFolderTo = (folderId: string, targetPartId?: string) => {
    if (!onChange) return;
    const result = moveCadFolder(document, folderId, targetPartId);
    if ('document' in result) onChange(result.document);
  };
  const onEntryDragOver = (entry: FeatureEntry, event: DragEvent) => {
    const dt = event.dataTransfer;
    // A step dropped on a plane's row goes just before that plane.
    if (entry.kind === 'plane' && onReorder && dt.types.includes(kStepDrag)) return stepDrop.over(event, `${kPlaneDrop}${entry.id}`);
    if (entry.kind !== 'step') return stepDrop.leave();
    if (onRollTo && dt.types.includes('text/x-cad-rollback')) event.preventDefault();
    if (onReorder && dt.types.includes(kStepDrag)) stepDrop.over(event, entry.step.id);
    if (onChange && dt.types.includes(kFolderDrag)) event.preventDefault();
  };
  const finishStepDrop = (event: DragEvent, fn: (dragged: string) => void) => {
    event.preventDefault();
    stepDrop.end();
    const dragged = event.dataTransfer.getData(kStepDrag);
    if (dragged) fn(dragged);
  };
  const onEntryDrop = (entry: FeatureEntry, index: number, event: DragEvent) => {
    const dt = event.dataTransfer;
    if (entry.kind === 'plane' && dt.types.includes(kStepDrag))
      return finishStepDrop(event, d => onReorder?.(d, `${kPlaneDrop}${entry.id}`));
    if (entry.kind !== 'step') return;
    const draggedFolder = dt.getData(kFolderDrag);
    if (draggedFolder && onChange) {
      event.preventDefault();
      return moveFolderTo(draggedFolder, entry.step.partId);
    }
    // A step dropped on another goes just before it.
    if (dt.types.includes(kStepDrag)) return finishStepDrop(event, d => d !== entry.step.id && onReorder?.(d, entry.step.id));
    if (dt.types.includes('text/x-cad-rollback')) {
      event.preventDefault();
      rollToIndex(index);
    }
  };
  const onEntryKeyDown = (entry: FeatureEntry, event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      onAction(entry, 'edit');
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      // Delete removes the step straight away, as in the reference; undo brings it back.
      event.preventDefault();
      event.stopPropagation();
      if (menuItems(entry).find(i => i.action === 'delete')?.disabled) return;
      // The list keeps the keyboard once the row is gone, so undo works straight away.
      event.currentTarget.closest<HTMLElement>('section')?.focus();
      onAction(entry, 'delete');
    } else if (isContextMenuKey(event)) {
      const box = event.currentTarget.getBoundingClientRect();
      event.preventDefault();
      select(entry);
      setMenu({ entry, x: box.left + 24, y: box.bottom });
    }
  };
  const onEndDragOver = (e: DragEvent) => e.dataTransfer.types.includes(kStepDrag) && stepDrop.over(e, kListEnd);
  const onEndDrop = (e: DragEvent) => e.dataTransfer.types.includes(kStepDrag) && finishStepDrop(e, d => onReorder?.(d, kListEnd));
  const onFolderDragOver = (e: DragEvent) => {
    if (e.dataTransfer.types.includes(kFolderDrag)) e.preventDefault();
    if (e.dataTransfer.types.includes(kStepDrag)) stepDrop.leave();
  };
  const onFolderDrop = (partId: string | undefined, e: DragEvent) => {
    const id = e.dataTransfer.getData(kFolderDrag);
    if (id && onChange) {
      e.preventDefault();
      moveFolderTo(id, partId);
    }
  };
  const onFolderContext = (folderId: string, e: MouseEvent) => {
    e.preventDefault();
    setSelectedEntry(folderId);
    folders.openMenu(folderId, e.clientX, e.clientY);
  };
  const onFolderKey = (folderId: string, e: KeyboardEvent<HTMLButtonElement>) => {
    if (!isContextMenuKey(e)) return;
    e.preventDefault();
    const b = e.currentTarget.getBoundingClientRect();
    folders.openMenu(folderId, b.left, b.bottom);
  };
  const rollToEnd = () => {
    setBarMenu(null);
    onRollTo?.(null);
  };
  const entryKeys = entries.map(keyOf);
  const clickEntry = (entry: FeatureEntry) => {
    if (entry.kind === 'plane' || entry.kind === 'connector') onPickPlane?.(entry.id);
    select(entry);
  };
  const dragStep = (entry: FeatureEntry, e: DragEvent) => {
    if (entry.kind !== 'step') return;
    startDrag(e, kStepDrag, entry.step.id);
    stepDrop.start(entry.step.id);
  };
  const renderBar = (stepId: string | null, barLabel?: string) => (
    <RollbackBar stepId={stepId} stepIds={stepIds} onRollTo={onRollTo} onMenu={(x, y) => setBarMenu({ x, y })} label={barLabel} />
  );
  const onMenuSelect = (action: FeatureAction) => {
    if (!menu) return;
    const { entry } = menu;
    setMenu(null);
    if (action === 'rename' && entry.kind === 'step') setRenaming(entry.step.id);
    // A new folder starts with the row's part.
    else if (action === 'addToFolder') folders.newFolder(entry.kind === 'step' ? entry.step.partId : undefined);
    else if (action === 'toggleShown') onToggleShown?.(visibilityId(entry)!);
    else if (action === 'dependencies') setDepsOf(keyOf(entry));
    else onAction(entry, action);
  };
  const menuVis = menu ? visibilityId(menu.entry) : null;
  const menuOptions = menu && {
    rolledBack: rollbackAt >= 0 && entries.findIndex(e => keyOf(e) === keyOf(menu.entry)) > rollbackAt,
    last: keyOf(entries.at(-1)!) === keyOf(menu.entry),
    sketchName: sketchOf(menu.entry),
    shown: onToggleShown && menuVis ? shown?.(menuVis) !== false : undefined,
    folders: !!onChange && !inFolder(menu.entry),
    suppressed: menu.entry.kind === 'variable' && variableOff(menu.entry.id),
  };
  const planeToggle =
    planeMenu && onToggleShown
      ? [{ label: shown?.(planeMenu.plane) === false ? 'Show' : 'Hide', onSelect: () => onToggleShown(planeMenu.plane) }]
      : [];
  const planeItems = planeMenu
    ? [...(onNewSketch ? [{ label: 'New sketch', onSelect: () => onNewSketch(planeMenu.plane) }] : []), ...planeToggle]
    : [];
  const endDropClass = cx(
    'cad-feature-end-drop',
    stepDrop.drop?.onto === kListEnd && stepDrop.drop.before === null && 'cad-feature-drop-before'
  );
  return (
    <section className="cad-studio-features" aria-label="Features" tabIndex={-1}>
      <div className="cad-panel-heading">
        <h2>
          Features ({countText})
          {brokenCount > 0 && (
            <span className="cad-feature-error-badge" role="status" aria-label={brokenLabel} title={brokenLabel}>
              {brokenCount}
            </span>
          )}
        </h2>
        {onChange && (
          <button
            type="button"
            aria-label="New folder"
            title="Group neighbouring parts and planes in a folder"
            onClick={() => folders.newFolder()}>
            ＋
          </button>
        )}
      </div>
      <FeatureFilterBox />
      {(onPickPlane || onToggleShown) && (
        <DefaultGeometryList
          elided={!!visible}
          hasPlaneMenu={!!onNewSketch}
          onPlaneMenu={setPlaneMenu}
          {...{ selectedPlane, shown, onPickPlane, onToggleShown }}
        />
      )}
      <ol
        onDragLeave={e => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) stepDrop.leave();
        }}>
        {entries.map((entry, index) => {
          // A run of rows the filter drops is one "…".
          if (visible && !visible.has(keyOf(entry)))
            return index === 0 || visible.has(keyOf(entries[index - 1]!)) ? (
              <li key={`elided:${keyOf(entry)}`} className="cad-feature-elided">
                …
              </li>
            ) : null;
          if (entry.kind === 'folder') {
            const folder = document.folders!.find(f => f.id === entry.id)!;
            const contained = cadFolderSteps(document, folder.id);
            const rollbackInside = !!rollback && contained.some(step => step.id === rollback);
            const folderClass = cx(folder.suppressed && 'cad-feature-suppressed', 'cad-folder-row', dropClass(folder.id));
            const toggleLabel = `${folder.collapsed ? 'Expand' : 'Collapse'} ${folder.name}`;
            const insideLabel =
              folder.collapsed && rollbackInside ? `Shown through ${contained.find(s => s.id === rollback)?.label}` : undefined;
            return (
              <li key={folder.id} className={folderClass} onDragOver={onFolderDragOver} onDrop={e => onFolderDrop(folder.partIds[0], e)}>
                <button
                  type="button"
                  className="cad-folder-disclosure"
                  aria-label={toggleLabel}
                  aria-expanded={!folder.collapsed}
                  onClick={() => folders.toggle(folder)}>
                  <span aria-hidden="true">{folder.collapsed ? '▸' : '▾'}</span>
                </button>
                <button
                  type="button"
                  aria-current={selectedEntry === folder.id ? 'true' : undefined}
                  aria-haspopup="menu"
                  draggable={!!onChange}
                  onDragStart={e => startDrag(e, kFolderDrag, folder.id)}
                  onClick={() => setSelectedEntry(folder.id)}
                  onDoubleClick={() => folders.settings(folder.id)}
                  onContextMenu={e => onFolderContext(folder.id, e)}
                  onKeyDown={e => onFolderKey(folder.id, e)}>
                  <span aria-hidden="true">▰</span>
                  <span>{folder.name}</span>
                </button>
                {insideLabel && renderBar(rollback ?? null, insideLabel)}
              </li>
            );
          }
          const step = entry.kind === 'step' ? entry.step : null;
          const folderId = folderOfFeature(document, entry);
          const folder = document.folders?.find(f => f.id === folderId);
          if (step && renaming === step.id)
            return (
              <li key={keyOf(entry)}>
                <FeatureRenameInput step={step} onCommit={name => onRename(step, name)} onCancel={() => setRenaming(null)} />
              </li>
            );
          const rowKey = keyOf(entry);
          const visId = visibilityId(entry);
          const brokenText = step?.broken ? brokenMessage(step) : undefined;
          const rowClass = cx(
            rollbackAt >= 0 && index > rollbackAt && 'cad-feature-rolled-back',
            folderId && 'cad-folder-child',
            folder?.suppressed && 'cad-feature-suppressed',
            (step?.suppressed || (entry.kind === 'variable' && variableOff(entry.id))) && 'cad-feature-suppressed',
            step?.broken && 'cad-feature-broken',
            visId && shown?.(visId) === false && 'cad-feature-hidden',
            dropClass(rowKey)
          );
          return (
            <li
              key={rowKey}
              hidden={!!folder?.collapsed}
              onDragOver={e => onEntryDragOver(entry, e)}
              onDrop={e => onEntryDrop(entry, index, e)}
              className={rowClass}>
              <button
                type="button"
                aria-current={rowKey === selectedEntry ? 'true' : undefined}
                aria-pressed={entry.kind === 'plane' ? selectedPlane === entry.id : undefined}
                aria-haspopup="menu"
                aria-description={brokenText}
                onClick={() => clickEntry(entry)}
                onDoubleClick={() => onAction(entry, 'edit')}
                draggable={!!onReorder && entry.kind === 'step' && entry.step.kind !== 'partCut'}
                onDragStart={e => dragStep(entry, e)}
                onDragEnd={stepDrop.end}
                onContextMenu={e => open(entry, e)}
                onPointerEnter={() => onHover?.(entry)}
                onPointerLeave={() => onHover?.(null)}
                onKeyDown={e => onEntryKeyDown(entry, e)}>
                <span aria-hidden="true">{kIcons[step ? step.kind : (entry.kind as 'variable' | 'plane' | 'connector')]}</span>
                <span>{label(entry)}</span>
                {step?.detail && <small>{step.detail}</small>}
                {brokenText && (
                  <span className="cad-feature-warning" role="img" aria-label="Error" title={brokenText}>
                    ⚠
                  </span>
                )}
              </button>
              {/* Below the rollback bar a step is left out of the view, so there's nothing for an eye to show or hide. */}
              {onToggleShown && visId && !(rollbackAt >= 0 && index > rollbackAt) && (
                <Eye name={label(entry)} shown={shown?.(visId) ?? true} onToggle={() => onToggleShown(visId)} />
              )}
              {step && stepDrop.drop?.error && stepDrop.drop.onto === step.id && (
                <span className={`cad-feature-drop-reason${stepDrop.drop.above ? ' cad-feature-drop-reason-above' : ''}`} role="status">
                  {stepDrop.drop.error}
                </span>
              )}
              {index === rollbackAt && (index < entries.length - 1 || onRollTo) && renderBar(step?.id ?? null)}
            </li>
          );
        })}
        {pending && (
          <li className={pendingShown ? 'cad-feature-pending cad-feature-broken' : 'cad-feature-pending'}>
            <button type="button" aria-description={pendingFail}>
              <span aria-hidden="true">{kIcons[pending.kind]}</span>
              <span>{pending.label}</span>
              {pendingFail && (
                <span className="cad-feature-warning" role="img" aria-label="Error" title={pendingFail}>
                  ⚠
                </span>
              )}
            </button>
          </li>
        )}
        {onReorder && (
          // The free space under the last row: a step dropped there goes to the end of the list.
          <li className={endDropClass} aria-label="End of feature list" onDragOver={onEndDragOver} onDrop={onEndDrop} />
        )}
      </ol>
      {onRollTo && rollbackAt < 0 && renderBar(null)}
      {folders.controls}
      {barMenu && onRollTo && <RollbackBarMenu x={barMenu.x} y={barMenu.y} onBlur={() => setBarMenu(null)} onRollToEnd={rollToEnd} />}
      {menu && menuOptions && (
        <FeatureContextMenu
          menuRef={menuRef}
          entry={menu.entry}
          x={menu.x}
          y={menu.y}
          ariaLabel={`${label(menu.entry)} actions`}
          options={menuOptions}
          onClose={() => setMenu(null)}
          onSelectItem={onMenuSelect}
        />
      )}
      {depsOf && entries.some(e => keyOf(e) === depsOf) && (
        <FeatureDependenciesPanel document={document} entryKey={depsOf} label={labelOf} order={entryKeys} onClose={() => setDepsOf(null)} />
      )}
      {planeMenu && <PartRowMenu name={planeMenu.name} x={planeMenu.x} y={planeMenu.y} onClose={closePlaneMenu} items={planeItems} />}
    </section>
  );
}
