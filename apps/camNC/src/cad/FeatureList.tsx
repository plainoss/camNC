import { useDesignUnits } from './designUnits';
import { filteredFeatureRows, useFeatureFilter } from './featureFilter';
import { FeatureDependenciesPanel, FeatureFilterBox } from './FeatureListTools';
import { cadFolderSteps, cadVariableValues, designSteps, moveCadFolder, type CadDocument } from '@wbcnc/cad';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { dialogFailingNow, pendingProblemNow, subscribeDialogFailing, subscribePendingProblem } from './pendingProblem';
import { kBasePlanes } from './basePlanes';
import type { DesignStep } from '@wbcnc/cad';
import { PartRowMenu } from './PartRowMenu';
import { formatCadValue } from './valueExpressions';
import { useFolderControls } from './FolderControls';
import { RollbackBar } from './RollbackBar';
import { kListEnd, kPlaneDrop, useStepDrop, type StepDropCheck } from './stepDrop';
import { folderFeatureEntries, folderOfFeature, type ListedFeatureEntry } from './folderFeatureEntries';
import './featureList.css';

const kIcons: Record<DesignStep['kind'] | 'variable' | 'plane' | 'connector', string> = {
  variable: '(x)',
  plane: '▱',
  connector: '⊥',
  sketch: '✎',
  extrude: '▮',
  move: '⇥',
  faceSketch: '✎',
  cut: '⌴',
  fillet: '◜',
  draft: '⏢',
  mirror: '⧎',
  copy: '⧉',
  pattern: '⋯',
  partCut: '⊟',
  split: '⫼',
};

/** The eye on a row whose feature shows in the view: a sketch, a plane or the origin. */
function Eye({ name, shown, onToggle }: { name: string; shown: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="cad-feature-eye"
      // Named for what it does only, so the row keeps its name to itself; its title says which feature.
      aria-label={shown ? 'Hide' : 'Show'}
      title={`${shown ? 'Hide' : 'Show'} ${name} in the view`}
      aria-pressed={shown}
      onClick={event => {
        event.stopPropagation();
        onToggle();
      }}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
        {shown ? <circle cx="12" cy="12" r="3" /> : <path d="M4 4l16 16" />}
      </svg>
    </button>
  );
}

/** A row of the list: a design variable, a plane made to sketch on, or a step of how the design is built. */
export type FeatureEntry =
  | { kind: 'variable'; id: string }
  | { kind: 'plane'; id: string }
  | { kind: 'connector'; id: string }
  | { kind: 'step'; step: DesignStep };
export type FeatureAction =
  | 'edit'
  | 'editSketch'
  | 'rename'
  | 'suppress'
  | 'rollTo'
  | 'rollToEnd'
  | 'delete'
  | 'newSketch'
  | 'export'
  | 'addToFolder'
  | 'toggleShown'
  | 'dependencies'
  | 'unavailable';

/** A menu item the reference offers that camNC has nothing behind yet: listed, but greyed with the reason. */
const unavailable = (label: string) => ({ action: 'unavailable' as const, label, disabled: true, title: 'Not available yet' });

/** What each row's menu offers, in the reference's order, and why an item isn't there for it. */
function menuItems(
  entry: FeatureEntry,
  {
    rolledBack = false,
    last = false,
    sketchName = 'sketch',
    shown,
    folders = false,
    suppressed = false,
  }: {
    /** A variable switched off: its menu offers to switch it back on. */
    suppressed?: boolean;
    rolledBack?: boolean;
    last?: boolean;
    sketchName?: string;
    /** Whether a sketch row shows, when its eye can be switched from here. */
    shown?: boolean;
    folders?: boolean;
  } = {}
): { action: FeatureAction; label: string; disabled?: boolean; title?: string }[] {
  if (entry.kind === 'variable')
    return [
      { action: 'edit', label: 'Edit…' },
      unavailable('Add selection to folder…'),
      unavailable('Section view…'),
      { action: 'suppress', label: suppressed ? 'Unsuppress' : 'Suppress' },
      unavailable('Dynamic suppression'),
      unavailable('Add comment'),
      { action: 'delete', label: 'Delete' },
    ];
  if (entry.kind === 'connector')
    return [
      { action: 'edit', label: 'Edit…' },
      { action: 'delete', label: 'Delete' },
    ];
  if (entry.kind === 'plane')
    return [
      { action: 'newSketch' as const, label: 'New sketch' },
      { action: 'edit', label: 'Edit…' },
      { action: 'delete', label: 'Delete' },
    ];
  const { kind } = entry.step;
  const sketch = kind === 'sketch' || kind === 'faceSketch';
  const rename = kind === 'sketch' || kind === 'extrude' ? [{ action: 'rename' as const, label: 'Rename' }] : [];
  // A part is in one folder at most, so one already in a folder has nothing to add.
  const folder = {
    action: 'addToFolder' as const,
    label: 'Add selection to folder…',
    disabled: !folders,
    title: 'Its part is already in a folder.',
  };
  const suppress = sketch
    ? { action: 'unavailable' as const, label: 'Suppress', disabled: true, title: 'A sketch is suppressed with the extrude made from it.' }
    : {
        action: 'suppress' as const,
        label: entry.step.suppressed ? 'Unsuppress' : 'Suppress',
        disabled: kind === 'move',
        title: 'A move is undone by deleting it.',
      };
  const remove = { action: 'delete' as const, label: 'Delete', disabled: kind === 'faceSketch' || kind === 'copy' };
  // A step past the bar can only be named, grouped, switched off, rolled to or deleted until the design reaches it.
  if (rolledBack)
    return [
      ...rename,
      folder,
      suppress,
      unavailable('Dynamic suppression'),
      unavailable('Add comment'),
      { action: 'rollTo', label: 'Roll to here' },
      { action: 'rollToEnd', label: 'Roll to end' },
      remove,
    ];
  return [
    ...rename,
    { action: 'edit', label: 'Edit…' },
    // Named for the sketch it opens, as Edit Sketch 1….
    ...(kind === 'extrude' ? [{ action: 'editSketch' as const, label: `Edit ${sketchName}…` }] : []),
    ...(sketch ? [unavailable('Copy sketch')] : []),
    unavailable('Show dimensions'),
    folder,
    ...(kind === 'sketch' && shown !== undefined ? [{ action: 'toggleShown' as const, label: shown ? 'Hide' : 'Show' }] : []),
    ...(sketch ? [unavailable(`Create Drawing of ${entry.step.label}…`), { action: 'export' as const, label: 'Export as DXF/SVG…' }] : []),
    suppress,
    unavailable('Dynamic suppression'),
    unavailable('Add comment'),
    unavailable('Zoom to selection'),
    ...(sketch ? [unavailable('View normal to')] : []),
    { action: 'dependencies', label: 'Show dependencies…' },
    // The last step has nothing after it to roll back from.
    ...(sketch || !last ? [{ action: 'rollTo' as const, label: 'Roll to here' }] : []),
    sketch ? unavailable('Edit sketch appearance…') : unavailable('Add appearance to feature…'),
    remove,
  ];
}

/**
 * The design's features as one list, as it's built: its variables (`#name = value`), then each step. Click a row to
 * select it, double-click it to edit it, and right-click it for what else can be done with it.
 */
export function FeatureList({
  document,
  selectedPartId,
  initialSelection,
  onSelect,
  onAction,
  onRename,
  rollback,
  onRollTo,
  onReorder,
  reorderDrop,
  onHover,
  selectedPlane,
  onPickPlane,
  shown,
  onToggleShown,
  featureProblems,
  onNewSketch,
  onChange,
  preview,
  pending: pendingGiven,
}: {
  document: CadDocument;
  selectedPartId: string | null;
  /** The row selected when the list first shows, such as a step just finished elsewhere. */
  initialSelection?: string;
  onSelect: (entry: FeatureEntry) => void;
  onAction: (entry: FeatureEntry, action: FeatureAction) => void;
  /** A step's new name, typed in place of its row. It names that feature only, never the part it makes. */
  onRename: (step: DesignStep, name: string) => void;
  /** The step being edited: the ones after it are greyed out, as the design is shown only that far. */
  rollback?: string | null;
  /**
   * Moves the rollback bar to just after a step, or to the end with null, as dragging it, stepping it with the arrow keys
   * or Roll to here does in the reference. Without it the bar only shows while a step is edited.
   */
  onRollTo?: (stepId: string | null) => void;
  /** A step dragged onto another, to go just before it. */
  onReorder?: (stepId: string, beforeStepId: string) => void;
  /** Where a step dragged over another would land, or why it can't go there, to show before it's dropped. */
  reorderDrop?: StepDropCheck;
  /** A row hovered, for the view to highlight what it made; null when the pointer leaves. */
  onHover?: (entry: FeatureEntry | null) => void;
  /** The base plane picked, in the list or the view, and picking one, as the reference lists them first. */
  selectedPlane?: string | null;
  onPickPlane?: (plane: string) => void;
  /**
   * Whether a sketch (by its step's id), a plane or the origin shows in the view, and switching it, with the eye each
   * such row has. Hidden, its row is greyed.
   */
  shown?: (id: string) => boolean;
  /** Why each part, by id, wasn't built from its solved sketch, as its last check found: its Extrude shows as broken. */
  featureProblems?: Readonly<Record<string, string>>;
  onToggleShown?: (id: string) => void;
  /** New sketch, from a base plane's right-click menu, as the reference's. */
  onNewSketch?: (plane: string) => void;
  onChange?: (document: CadDocument) => void;
  /** The design as the open dialog would make it: a row that couldn't be made so shows as broken while it's open. */
  preview?: CadDocument;
  /** A new feature's row while its dialog is open and it isn't made yet, as Sketch 2 before its plane is picked. */
  pending?: { kind: 'sketch' | 'fillet' | 'copy' | 'partCut'; label: string };
}) {
  const { formatLength, lengthUnit } = useDesignUnits();
  const { scope } = cadVariableValues(document);
  const variableOff = (id: string) => !!document.variables?.find(variable => variable.id === id)?.suppressed;
  const pendingProblem = useSyncExternalStore(subscribePendingProblem, pendingProblemNow);
  const previewed = useMemo(() => (preview && preview !== document ? designSteps(preview) : null), [preview, document]);
  const dialogFailing = useSyncExternalStore(subscribeDialogFailing, dialogFailingNow);
  const pendingListed = (label: string) =>
    folderFeatureEntries(document).some(entry => entry.kind === 'step' && entry.step.label === label);
  // A new step whose dialog can't make it yet, as a Split with nothing picked, is listed by its dialog's title, marked.
  const pending =
    pendingGiven ??
    (dialogFailing && dialogFailing.title.startsWith('Split ') && !pendingListed(dialogFailing.title)
      ? { kind: 'split' as const, label: dialogFailing.title }
      : undefined);
  const pendingShown = pendingProblem ?? (pending && dialogFailing?.title === pending.label ? dialogFailing.message : null);
  const entries = folderFeatureEntries(document).map(entry => {
    if (entry.kind !== 'step' || entry.step.broken || entry.step.suppressed) return entry;
    // The step an open dialog is setting fails as its title says.
    if (dialogFailing && dialogFailing.title === entry.step.label)
      return { ...entry, step: { ...entry.step, broken: dialogFailing.message } };
    const failing = previewed?.find(step => step.id === entry.step.id)?.broken;
    if (failing) return { ...entry, step: { ...entry.step, broken: failing } };
    // An extrude that wasn't built says why, and its sketch says when it isn't fully defined.
    const problem =
      entry.step.kind === 'extrude'
        ? featureProblems?.[entry.step.partId]
        : entry.step.kind === 'sketch' && featureProblems?.[entry.step.id];
    return problem ? { ...entry, step: { ...entry.step, broken: problem } } : entry;
  });
  /** What hovering a broken row says, as the reference does: the feature by its name, then why. */
  const brokenMessage = (step: DesignStep) =>
    step.broken === 'is not fully defined' ? `${step.label} ${step.broken}` : `${step.label} did not regenerate properly: ${step.broken}`;
  const [selectedEntry, setSelectedEntry] = useState<string | null>(initialSelection ?? null);
  const folders = useFolderControls({ document, onChange, onRollTo, selectedPartId });
  const select = (entry: FeatureEntry) => {
    setSelectedEntry(entry.kind === 'step' ? entry.step.id : entry.id);
    onSelect(entry);
  };
  const [menu, setMenu] = useState<{ entry: FeatureEntry; x: number; y: number } | null>(null);
  const [planeMenu, setPlaneMenu] = useState<{ plane: string; name: string; x: number; y: number } | null>(null);
  const closePlaneMenu = useCallback(() => setPlaneMenu(null), []);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [dependenciesOf, setDependenciesOf] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>('[role=menuitem]:not([aria-disabled])')?.focus();
    const close = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(null);
    };
    window.addEventListener('pointerdown', close, true);
    return () => window.removeEventListener('pointerdown', close, true);
  }, [menu]);
  const label = (entry: ListedFeatureEntry) => {
    if (entry.kind === 'folder') return document.folders!.find(folder => folder.id === entry.id)!.name;
    if (entry.kind === 'step') return entry.step.label;
    if (entry.kind === 'plane') return document.planes!.find(candidate => candidate.id === entry.id)!.name;
    if (entry.kind === 'connector') return document.mateConnectors!.find(candidate => candidate.id === entry.id)!.name;
    const variable = document.variables!.find(candidate => candidate.id === entry.id)!;
    const result = scope[variable.name];
    const unit = result?.kind === 'length' ? ` ${lengthUnit}` : result?.kind === 'angle' ? ' deg' : '';
    return `#${variable.name} = ${result ? `${result.kind === 'length' ? formatLength(result.value) : formatCadValue(result.value)}${unit}` : variable.expression}`;
  };
  /** What a row's eye shows or hides: a sketch, by its step's id, or a plane. */
  const visibilityId = (entry: FeatureEntry) =>
    entry.kind === 'plane' ? entry.id : entry.kind === 'step' && entry.step.kind === 'sketch' ? entry.step.id : null;
  const key = (entry: ListedFeatureEntry) => (entry.kind === 'step' ? entry.step.id : entry.id);
  const rollbackAt = rollback ? entries.findIndex(entry => key(entry) === rollback) : -1;
  const inFolder = (entry: FeatureEntry) =>
    entry.kind === 'step' && !!document.folders?.some(folder => folder.partIds.includes(entry.step.partId));
  /** The name of the sketch an extrude row is made from, its own or the one it shares. */
  const sketchOf = (entry: FeatureEntry) => {
    if (entry.kind !== 'step') return undefined;
    const owner = document.parts.find(part => part.id === entry.step.partId)?.sketchOf ?? entry.step.partId;
    const row = entries.find(other => other.kind === 'step' && other.step.kind === 'sketch' && other.step.partId === owner);
    return row?.kind === 'step' ? row.step.label : undefined;
  };
  // With the bar movable it's always there: after the step it's rolled to, or at the end.
  const barAt = rollbackAt;
  const [barMenu, setBarMenu] = useState<{ x: number; y: number } | null>(null);
  const stepIds = entries.flatMap(entry => (entry.kind === 'step' ? [entry.step.id] : []));
  /** Rolls to just after the entry at an index; past the last step is the end. */
  const rollToIndex = (index: number) => {
    const entry = entries[index];
    if (!onRollTo || !entry || entry.kind !== 'step') return;
    onRollTo(entry.step.id === stepIds.at(-1) ? null : entry.step.id);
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
    if (!entry || entry.kind === 'folder') return entry && key(entry);
    const folder = document.folders?.find(candidate => candidate.id === folderOfFeature(document, entry));
    const dragged = entries.find(candidate => candidate.kind === 'step' && candidate.step.id === stepDrop.drop?.stepId);
    // The folder's variables and planes come before its steps, so the first step needn't follow the folder's row.
    const first = !entries
      .slice(0, index)
      .some(candidate => candidate.kind === 'step' && folderOfFeature(document, candidate) === folder?.id);
    if (folder && (folder.collapsed || (first && (!dragged || folderOfFeature(document, dragged) !== folder.id)))) return folder.id;
    return key(entry);
  };
  const landing = stepDrop.drop?.before;
  const dropBefore = landing ? dropRow(entries.findIndex(entry => key(entry) === landing)) : undefined;
  const dropClasses = (rowKey: string) => [
    rowKey === dropBefore && 'cad-feature-drop-before',
    stepDrop.drop?.error && stepDrop.drop.onto === rowKey && 'cad-feature-drop-refused',
  ];
  const brokenCount = entries.filter(entry => entry.kind === 'step' && entry.step.broken).length;
  // What the filter above the list keeps; null keeps everything. Rows it drops are shown as "…".
  const filterText = useFeatureFilter();
  const visible = filteredFeatureRows(
    document,
    entries.map(entry => ({
      key: key(entry),
      kind: entry.kind,
      label: label(entry),
      ...(entry.kind === 'step' && { step: entry.step }),
      ...(entry.kind === 'variable' && { variable: document.variables!.find(candidate => candidate.id === entry.id)!.name }),
      ...(entry.kind !== 'folder' && {
        folder: document.folders?.find(folder => folder.id === folderOfFeature(document, entry))?.name,
        shown: visibilityId(entry) ? shown?.(visibilityId(entry)!) !== false : undefined,
      }),
    })),
    filterText
  );
  const labelOf = (rowKey: string) => {
    const entry = entries.find(candidate => key(candidate) === rowKey);
    return entry ? label(entry) : rowKey;
  };
  // The count takes in the default geometry listed above the features: the origin, when shown, and the base planes.
  const defaultRows = onPickPlane || onToggleShown ? (onToggleShown ? 1 : 0) + kBasePlanes.length : 0;
  return (
    <section className="cad-studio-features" aria-label="Features" tabIndex={-1}>
      <div className="cad-panel-heading">
        <h2>
          Features (
          {visible
            ? `${entries.filter(entry => entry.kind !== 'folder' && visible.has(key(entry))).length} of ${defaultRows + entries.filter(entry => entry.kind !== 'folder').length}`
            : defaultRows + entries.filter(entry => entry.kind !== 'folder').length}
          )
          {brokenCount > 0 && (
            <span
              className="cad-feature-error-badge"
              role="status"
              aria-label={`${brokenCount} with errors`}
              title={`${brokenCount} with errors`}>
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
      {visible && (onPickPlane || onToggleShown) && (
        <ul className="cad-default-geometry" aria-label="Default geometry">
          <li className="cad-feature-elided">…</li>
        </ul>
      )}
      {/* Listed in a sketch too, as in the reference, to show or hide; a plane is picked to sketch on from the studio. */}
      {!visible && (onPickPlane || onToggleShown) && (
        <ul className="cad-default-geometry" aria-label="Default geometry">
          {onToggleShown && (
            <li className={shown?.('origin') === false ? 'cad-feature-hidden' : undefined}>
              <span className="cad-default-origin">
                <span aria-hidden="true">⊙</span>
                <span>Origin</span>
              </span>
              <Eye name="Origin" shown={shown?.('origin') ?? true} onToggle={() => onToggleShown('origin')} />
            </li>
          )}
          {kBasePlanes.map(({ plane, label: name }) => (
            <li key={plane} className={shown?.(plane) === false ? 'cad-feature-hidden' : undefined}>
              <button
                type="button"
                aria-pressed={selectedPlane === plane}
                aria-haspopup={onNewSketch ? 'menu' : undefined}
                onClick={() => onPickPlane?.(plane)}
                onContextMenu={event => {
                  if (!onNewSketch && !onToggleShown) return;
                  event.preventDefault();
                  setPlaneMenu({ plane, name, x: event.clientX, y: event.clientY });
                }}>
                <span aria-hidden="true">▱</span>
                <span>{name}</span>
              </button>
              {onToggleShown && <Eye name={name} shown={shown?.(plane) ?? true} onToggle={() => onToggleShown(plane)} />}
            </li>
          ))}
        </ul>
      )}
      <ol
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) stepDrop.leave();
        }}>
        {entries.map((entry, index) => {
          // A run of rows the filter drops is one "…".
          if (visible && !visible.has(key(entry)))
            return index === 0 || visible.has(key(entries[index - 1]!)) ? (
              <li key={`elided:${key(entry)}`} className="cad-feature-elided">
                …
              </li>
            ) : null;
          if (entry.kind === 'folder') {
            const folder = document.folders!.find(folder => folder.id === entry.id)!;
            const contained = cadFolderSteps(document, folder.id);
            const rollbackInside = !!rollback && contained.some(step => step.id === rollback);
            return (
              <li
                key={folder.id}
                className={[folder.suppressed && 'cad-feature-suppressed', 'cad-folder-row', ...dropClasses(folder.id)]
                  .filter(Boolean)
                  .join(' ')}
                onDragOver={event => {
                  if (event.dataTransfer.types.includes('text/x-cad-folder')) event.preventDefault();
                  if (event.dataTransfer.types.includes('text/x-cad-step')) stepDrop.leave();
                }}
                onDrop={event => {
                  const id = event.dataTransfer.getData('text/x-cad-folder');
                  if (!id || !onChange) return;
                  event.preventDefault();
                  const result = moveCadFolder(document, id, folder.partIds[0]);
                  if ('document' in result) onChange(result.document);
                }}>
                <button
                  type="button"
                  className="cad-folder-disclosure"
                  aria-label={`${folder.collapsed ? 'Expand' : 'Collapse'} ${folder.name}`}
                  aria-expanded={!folder.collapsed}
                  onClick={() => folders.toggle(folder)}>
                  <span aria-hidden="true">{folder.collapsed ? '▸' : '▾'}</span>
                </button>
                <button
                  type="button"
                  aria-current={selectedEntry === folder.id ? 'true' : undefined}
                  aria-haspopup="menu"
                  draggable={!!onChange}
                  onDragStart={event => {
                    event.dataTransfer.setData('text/x-cad-folder', folder.id);
                    event.dataTransfer.effectAllowed = 'move';
                  }}
                  onClick={() => setSelectedEntry(folder.id)}
                  onDoubleClick={() => folders.settings(folder.id)}
                  onContextMenu={event => {
                    event.preventDefault();
                    setSelectedEntry(folder.id);
                    folders.openMenu(folder.id, event.clientX, event.clientY);
                  }}
                  onKeyDown={event => {
                    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                      event.preventDefault();
                      const box = event.currentTarget.getBoundingClientRect();
                      folders.openMenu(folder.id, box.left, box.bottom);
                    }
                  }}>
                  <span aria-hidden="true">▰</span>
                  <span>{folder.name}</span>
                </button>
                {folder.collapsed && rollbackInside && (
                  <RollbackBar
                    stepId={rollback ?? null}
                    stepIds={stepIds}
                    onRollTo={onRollTo}
                    onMenu={(x, y) => setBarMenu({ x, y })}
                    label={`Shown through ${contained.find(step => step.id === rollback)?.label}`}
                  />
                )}
              </li>
            );
          }
          const step = entry.kind === 'step' ? entry.step : null;
          const folderId = folderOfFeature(document, entry);
          const folder = document.folders?.find(folder => folder.id === folderId);
          if (step && renaming === step.id) {
            return (
              <li key={key(entry)}>
                <input
                  className="cad-feature-rename"
                  aria-label="New name"
                  defaultValue={step.label}
                  autoFocus
                  onFocus={event => event.currentTarget.select()}
                  onBlur={event => {
                    const name = event.currentTarget.value.trim();
                    if (name && name !== step.label) onRename(step, name);
                    setRenaming(null);
                  }}
                  onKeyDown={event => {
                    event.stopPropagation();
                    // Ctrl+A selects the whole name on every platform, as Cmd+A does on a Mac.
                    if (event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'a') {
                      event.preventDefault();
                      event.currentTarget.select();
                    } else if (event.key === 'Enter') event.currentTarget.blur();
                    else if (event.key === 'Escape') {
                      event.currentTarget.value = step.label;
                      event.currentTarget.blur();
                    }
                  }}
                />
              </li>
            );
          }
          return (
            <li
              key={key(entry)}
              hidden={!!folder?.collapsed}
              onDragOver={event => {
                // A step dropped on a plane's row goes just before that plane.
                if (entry.kind === 'plane' && onReorder && event.dataTransfer.types.includes('text/x-cad-step'))
                  return stepDrop.over(event, `${kPlaneDrop}${entry.id}`);
                if (entry.kind !== 'step') return stepDrop.leave();
                if (onRollTo && event.dataTransfer.types.includes('text/x-cad-rollback')) event.preventDefault();
                if (onReorder && event.dataTransfer.types.includes('text/x-cad-step')) stepDrop.over(event, entry.step.id);
                if (onChange && event.dataTransfer.types.includes('text/x-cad-folder')) event.preventDefault();
              }}
              onDrop={event => {
                if (entry.kind === 'plane' && event.dataTransfer.types.includes('text/x-cad-step')) {
                  event.preventDefault();
                  stepDrop.end();
                  const dragged = event.dataTransfer.getData('text/x-cad-step');
                  if (dragged) onReorder?.(dragged, `${kPlaneDrop}${entry.id}`);
                  return;
                }
                if (entry.kind !== 'step') return;
                const folderId = event.dataTransfer.getData('text/x-cad-folder');
                if (folderId && onChange) {
                  event.preventDefault();
                  const result = moveCadFolder(document, folderId, entry.step.partId);
                  if ('document' in result) onChange(result.document);
                  return;
                }
                if (event.dataTransfer.types.includes('text/x-cad-step')) {
                  // A step dropped on another goes just before it.
                  event.preventDefault();
                  stepDrop.end();
                  const dragged = event.dataTransfer.getData('text/x-cad-step');
                  if (dragged && dragged !== entry.step.id) onReorder?.(dragged, entry.step.id);
                  return;
                }
                if (!event.dataTransfer.types.includes('text/x-cad-rollback')) return;
                event.preventDefault();
                rollToIndex(index);
              }}
              className={
                [
                  rollbackAt >= 0 && index > rollbackAt && 'cad-feature-rolled-back',
                  folderId && 'cad-folder-child',
                  folder?.suppressed && 'cad-feature-suppressed',
                  (step?.suppressed || (entry.kind === 'variable' && variableOff(entry.id))) && 'cad-feature-suppressed',
                  step?.broken && 'cad-feature-broken',
                  visibilityId(entry) && shown?.(visibilityId(entry)!) === false && 'cad-feature-hidden',
                  ...dropClasses(key(entry)),
                ]
                  .filter(Boolean)
                  .join(' ') || undefined
              }>
              <button
                type="button"
                aria-current={key(entry) === selectedEntry ? 'true' : undefined}
                aria-pressed={entry.kind === 'plane' ? selectedPlane === entry.id : undefined}
                aria-haspopup="menu"
                aria-description={step?.broken && brokenMessage(step)}
                onClick={() => {
                  // A plane is picked to sketch on, as a base plane is.
                  // A mate connector is picked too, by a field waiting for a direction.
                  if (entry.kind === 'plane' || entry.kind === 'connector') onPickPlane?.(entry.id);
                  select(entry);
                }}
                onDoubleClick={() => onAction(entry, 'edit')}
                draggable={!!onReorder && entry.kind === 'step' && entry.step.kind !== 'partCut'}
                onDragStart={event => {
                  if (entry.kind !== 'step') return;
                  event.dataTransfer.setData('text/x-cad-step', entry.step.id);
                  event.dataTransfer.effectAllowed = 'move';
                  stepDrop.start(entry.step.id);
                }}
                onDragEnd={stepDrop.end}
                onContextMenu={event => open(entry, event)}
                onPointerEnter={() => onHover?.(entry)}
                onPointerLeave={() => onHover?.(null)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    onAction(entry, 'edit');
                  } else if (event.key === 'Delete' || event.key === 'Backspace') {
                    // Delete removes the step straight away, as in the reference; undo brings it back.
                    event.preventDefault();
                    event.stopPropagation();
                    if (menuItems(entry).find(item => item.action === 'delete')?.disabled) return;
                    // The list keeps the keyboard once the row is gone, so undo works straight away.
                    event.currentTarget.closest<HTMLElement>('section')?.focus();
                    onAction(entry, 'delete');
                  } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                    const box = event.currentTarget.getBoundingClientRect();
                    event.preventDefault();
                    select(entry);
                    setMenu({ entry, x: box.left + 24, y: box.bottom });
                  }
                }}>
                <span aria-hidden="true">{kIcons[step ? step.kind : (entry.kind as 'variable' | 'plane' | 'connector')]}</span>
                <span>{label(entry)}</span>
                {step?.detail && <small>{step.detail}</small>}
                {step?.broken && (
                  <span className="cad-feature-warning" role="img" aria-label="Error" title={brokenMessage(step)}>
                    ⚠
                  </span>
                )}
              </button>
              {/* Below the rollback bar a step is left out of the view, so there's nothing for an eye to show or hide. */}
              {onToggleShown && visibilityId(entry) && !(rollbackAt >= 0 && index > rollbackAt) && (
                <Eye
                  name={label(entry)}
                  shown={shown?.(visibilityId(entry)!) ?? true}
                  onToggle={() => onToggleShown(visibilityId(entry)!)}
                />
              )}
              {step && stepDrop.drop?.error && stepDrop.drop.onto === step.id && (
                <span className={`cad-feature-drop-reason${stepDrop.drop.above ? ' cad-feature-drop-reason-above' : ''}`} role="status">
                  {stepDrop.drop.error}
                </span>
              )}
              {index === barAt && (index < entries.length - 1 || onRollTo) && (
                <RollbackBar stepId={step?.id ?? null} stepIds={stepIds} onRollTo={onRollTo} onMenu={(x, y) => setBarMenu({ x, y })} />
              )}
            </li>
          );
        })}
        {pending && (
          <li className={pendingShown ? 'cad-feature-pending cad-feature-broken' : 'cad-feature-pending'}>
            <button
              type="button"
              aria-description={pendingShown ? `${pending.label} did not regenerate properly: ${pendingShown}` : undefined}>
              <span aria-hidden="true">{kIcons[pending.kind]}</span>
              <span>{pending.label}</span>
              {pendingShown && (
                <span
                  className="cad-feature-warning"
                  role="img"
                  aria-label="Error"
                  title={`${pending.label} did not regenerate properly: ${pendingShown}`}>
                  ⚠
                </span>
              )}
            </button>
          </li>
        )}
        {onReorder && (
          // The free space under the last row: a step dropped there goes to the end of the list.
          <li
            className={[
              'cad-feature-end-drop',
              stepDrop.drop?.onto === kListEnd && stepDrop.drop.before === null && 'cad-feature-drop-before',
            ]
              .filter(Boolean)
              .join(' ')}
            aria-label="End of feature list"
            onDragOver={event => {
              if (event.dataTransfer.types.includes('text/x-cad-step')) stepDrop.over(event, kListEnd);
            }}
            onDrop={event => {
              if (!event.dataTransfer.types.includes('text/x-cad-step')) return;
              event.preventDefault();
              stepDrop.end();
              const dragged = event.dataTransfer.getData('text/x-cad-step');
              if (dragged) onReorder(dragged, kListEnd);
            }}
          />
        )}
      </ol>
      {onRollTo && rollbackAt < 0 && (
        <RollbackBar stepId={null} stepIds={stepIds} onRollTo={onRollTo} onMenu={(x, y) => setBarMenu({ x, y })} />
      )}
      {folders.controls}
      {barMenu && onRollTo && (
        <div className="cad-feature-menu" role="menu" aria-label="Rollback bar actions" style={{ left: barMenu.x, top: barMenu.y }}>
          <button
            type="button"
            role="menuitem"
            autoFocus
            onBlur={() => setBarMenu(null)}
            onClick={() => {
              setBarMenu(null);
              onRollTo(null);
            }}>
            Roll to end
          </button>
        </div>
      )}
      {menu && (
        <div
          ref={menuRef}
          className="cad-feature-menu"
          role="menu"
          aria-label={`${label(menu.entry)} actions`}
          style={{ left: menu.x, top: menu.y }}
          onKeyDown={event => {
            event.stopPropagation();
            if (event.key === 'Escape') setMenu(null);
            else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const items = [...menuRef.current!.querySelectorAll<HTMLElement>('[role=menuitem]:not([aria-disabled])')];
              const at = items.indexOf(window.document.activeElement as HTMLElement);
              items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
            }
          }}>
          {menuItems(menu.entry, {
            rolledBack: rollbackAt >= 0 && entries.findIndex(entry => key(entry) === key(menu.entry)) > rollbackAt,
            last: key(entries.at(-1)!) === key(menu.entry),
            sketchName: sketchOf(menu.entry),
            shown: onToggleShown && visibilityId(menu.entry) ? shown?.(visibilityId(menu.entry)!) !== false : undefined,
            folders: !!onChange && !inFolder(menu.entry),
            suppressed: menu.entry.kind === 'variable' && variableOff(menu.entry.id),
          }).map(item => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              aria-disabled={item.disabled || undefined}
              title={item.disabled ? item.title : undefined}
              onClick={() => {
                if (item.disabled) return;
                const { entry } = menu;
                setMenu(null);
                if (item.action === 'rename' && entry.kind === 'step') setRenaming(entry.step.id);
                // A new folder starts with the row's part.
                else if (item.action === 'addToFolder') folders.newFolder(entry.kind === 'step' ? entry.step.partId : undefined);
                else if (item.action === 'toggleShown') onToggleShown?.(visibilityId(entry)!);
                else if (item.action === 'dependencies') setDependenciesOf(key(entry));
                else onAction(entry, item.action);
              }}>
              {item.label}
            </button>
          ))}
        </div>
      )}
      {dependenciesOf && entries.some(entry => key(entry) === dependenciesOf) && (
        <FeatureDependenciesPanel
          document={document}
          entryKey={dependenciesOf}
          label={labelOf}
          order={entries.map(key)}
          onClose={() => setDependenciesOf(null)}
        />
      )}
      {planeMenu && (
        <PartRowMenu
          name={planeMenu.name}
          x={planeMenu.x}
          y={planeMenu.y}
          onClose={closePlaneMenu}
          items={[
            ...(onNewSketch ? [{ label: 'New sketch', onSelect: () => onNewSketch(planeMenu.plane) }] : []),
            ...(onToggleShown
              ? [{ label: shown?.(planeMenu.plane) === false ? 'Show' : 'Hide', onSelect: () => onToggleShown(planeMenu.plane) }]
              : []),
          ]}
        />
      )}
    </section>
  );
}
