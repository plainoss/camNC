import type { DesignStep } from '@wbcnc/cad';
import type { RefObject } from 'react';
import { kBasePlanes } from './basePlanes';

// biome-ignore format: compact lookup table
// oxlint-disable-next-line react/only-export-components -- icon lookup shared with FeatureList
export const kIcons: Record<DesignStep['kind'] | 'variable' | 'plane' | 'connector', string> = {
  variable: '(x)', plane: '▱', connector: '⊥', sketch: '✎', extrude: '▮', move: '⇥', faceSketch: '✎',
  cut: '⌴', fillet: '◜', draft: '⏢', mirror: '⧎', copy: '⧉', pattern: '⋯', partCut: '⊟', split: '⫼',
};

/** The eye on a row whose feature shows in the view: a sketch, a plane or the origin. */
export function Eye({ name, shown, onToggle }: { name: string; shown: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="cad-feature-eye"
      // Named for what it does only, so the row keeps its name to itself; its title says which feature.
      aria-label={shown ? 'Hide' : 'Show'}
      title={`${shown ? 'Hide' : 'Show'} ${name} in the view`}
      aria-pressed={shown}
      onClick={e => {
        e.stopPropagation();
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

// biome-ignore format: compact union
export type FeatureAction =
  | 'edit' | 'editSketch' | 'rename' | 'suppress' | 'rollTo' | 'rollToEnd'
  | 'delete' | 'newSketch' | 'export' | 'addToFolder' | 'toggleShown' | 'dependencies' | 'unavailable';

type MenuItem = { action: FeatureAction; label: string; disabled?: boolean; title?: string };
type MenuOpts = { suppressed?: boolean; rolledBack?: boolean; last?: boolean; sketchName?: string; shown?: boolean; folders?: boolean };

/** A menu item the reference offers that camNC has nothing behind yet: listed, but greyed with the reason. */
const unavailable = (label: string): MenuItem => ({ action: 'unavailable', label, disabled: true, title: 'Not available yet' });
const item = (action: FeatureAction, label: string): MenuItem => ({ action, label });
const commonTrailing = [unavailable('Dynamic suppression'), unavailable('Add comment')];

/** What each row's menu offers, in the reference's order, and why an item isn't there for it. */
// oxlint-disable-next-line react/only-export-components -- pure menu item builder shared with FeatureList
export function menuItems(
  entry: FeatureEntry,
  { rolledBack = false, last = false, sketchName = 'sketch', shown, folders = false, suppressed = false }: MenuOpts = {}
): MenuItem[] {
  if (entry.kind === 'variable')
    return [
      item('edit', 'Edit…'),
      unavailable('Add selection to folder…'),
      unavailable('Section view…'),
      item('suppress', suppressed ? 'Unsuppress' : 'Suppress'),
      ...commonTrailing,
      item('delete', 'Delete'),
    ];
  if (entry.kind === 'connector') return [item('edit', 'Edit…'), item('delete', 'Delete')];
  if (entry.kind === 'plane') return [item('newSketch', 'New sketch'), item('edit', 'Edit…'), item('delete', 'Delete')];
  const { kind } = entry.step;
  const sketch = kind === 'sketch' || kind === 'faceSketch';
  const rename = kind === 'sketch' || kind === 'extrude' ? [item('rename', 'Rename')] : [];
  // A part is in one folder at most, so one already in a folder has nothing to add.
  const folder: MenuItem = {
    action: 'addToFolder',
    label: 'Add selection to folder…',
    disabled: !folders,
    title: 'Its part is already in a folder.',
  };
  const suppress: MenuItem = sketch
    ? { action: 'unavailable', label: 'Suppress', disabled: true, title: 'A sketch is suppressed with the extrude made from it.' }
    : {
        action: 'suppress',
        label: entry.step.suppressed ? 'Unsuppress' : 'Suppress',
        disabled: kind === 'move',
        title: 'A move is undone by deleting it.',
      };
  const remove: MenuItem = { action: 'delete', label: 'Delete', disabled: kind === 'faceSketch' || kind === 'copy' };
  // A step past the bar can only be named, grouped, switched off, rolled to or deleted until the design reaches it.
  if (rolledBack)
    return [...rename, folder, suppress, ...commonTrailing, item('rollTo', 'Roll to here'), item('rollToEnd', 'Roll to end'), remove];
  return [
    ...rename,
    item('edit', 'Edit…'),
    // Named for the sketch it opens, as Edit Sketch 1….
    ...(kind === 'extrude' ? [item('editSketch', `Edit ${sketchName}…`)] : []),
    ...(sketch ? [unavailable('Copy sketch')] : []),
    unavailable('Show dimensions'),
    folder,
    ...(kind === 'sketch' && shown !== undefined ? [item('toggleShown', shown ? 'Hide' : 'Show')] : []),
    ...(sketch ? [unavailable(`Create Drawing of ${entry.step.label}…`), item('export', 'Export as DXF/SVG…')] : []),
    suppress,
    ...commonTrailing,
    unavailable('Zoom to selection'),
    ...(sketch ? [unavailable('View normal to')] : []),
    item('dependencies', 'Show dependencies…'),
    // The last step has nothing after it to roll back from.
    ...(sketch || !last ? [item('rollTo', 'Roll to here')] : []),
    sketch ? unavailable('Edit sketch appearance…') : unavailable('Add appearance to feature…'),
    remove,
  ];
}

export function FeatureContextMenu(props: {
  menuRef: RefObject<HTMLDivElement | null>;
  entry: FeatureEntry;
  x: number;
  y: number;
  ariaLabel: string;
  options: MenuOpts;
  onClose: () => void;
  onSelectItem: (action: FeatureAction) => void;
}) {
  const { menuRef, entry, x, y, ariaLabel, options, onClose, onSelectItem } = props;
  return (
    <div
      ref={menuRef}
      className="cad-feature-menu"
      role="menu"
      aria-label={ariaLabel}
      style={{ left: x, top: y }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Escape') onClose();
        else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const items = [...menuRef.current!.querySelectorAll<HTMLElement>('[role=menuitem]:not([aria-disabled])')];
          const at = items.indexOf(window.document.activeElement as HTMLElement);
          items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
        }
      }}>
      {menuItems(entry, options).map(m => (
        <button
          key={m.label}
          type="button"
          role="menuitem"
          aria-disabled={m.disabled || undefined}
          title={m.disabled ? m.title : undefined}
          onClick={() => {
            if (!m.disabled) onSelectItem(m.action);
          }}>
          {m.label}
        </button>
      ))}
    </div>
  );
}

export function RollbackBarMenu({ x, y, onBlur, onRollToEnd }: { x: number; y: number; onBlur: () => void; onRollToEnd: () => void }) {
  return (
    <div className="cad-feature-menu" role="menu" aria-label="Rollback bar actions" style={{ left: x, top: y }}>
      <button type="button" role="menuitem" autoFocus onBlur={onBlur} onClick={onRollToEnd}>
        Roll to end
      </button>
    </div>
  );
}

export function FeatureRenameInput(props: { step: DesignStep; onCommit: (name: string) => void; onCancel: () => void }) {
  const { step, onCommit, onCancel } = props;
  return (
    <input
      className="cad-feature-rename"
      aria-label="New name"
      defaultValue={step.label}
      autoFocus
      onFocus={event => event.currentTarget.select()}
      onBlur={event => {
        const name = event.currentTarget.value.trim();
        if (name && name !== step.label) onCommit(name);
        onCancel();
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
  );
}

export function DefaultGeometryList(props: {
  elided: boolean;
  selectedPlane?: string | null;
  shown?: (id: string) => boolean;
  hasPlaneMenu: boolean;
  onPickPlane?: (plane: string) => void;
  onToggleShown?: (id: string) => void;
  onPlaneMenu: (menu: { plane: string; name: string; x: number; y: number }) => void;
}) {
  const { elided, selectedPlane, shown, hasPlaneMenu, onPickPlane, onToggleShown, onPlaneMenu } = props;
  if (elided)
    return (
      <ul className="cad-default-geometry" aria-label="Default geometry">
        <li className="cad-feature-elided">…</li>
      </ul>
    );
  return (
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
            aria-haspopup={hasPlaneMenu ? 'menu' : undefined}
            onClick={() => onPickPlane?.(plane)}
            onContextMenu={e => {
              if (hasPlaneMenu || onToggleShown) {
                e.preventDefault();
                onPlaneMenu({ plane, name, x: e.clientX, y: e.clientY });
              }
            }}>
            <span aria-hidden="true">▱</span>
            <span>{name}</span>
          </button>
          {onToggleShown && <Eye name={name} shown={shown?.(plane) ?? true} onToggle={() => onToggleShown(plane)} />}
        </li>
      ))}
    </ul>
  );
}
