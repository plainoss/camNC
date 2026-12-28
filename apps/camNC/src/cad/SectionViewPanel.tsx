import { useEffect, useId, useRef } from 'react';
import { CadUnitSuffix } from './CadValueInput';
import { FeatureDialog } from './FeatureDialog';
import { ViewInfoBanner } from './ViewInfoBanner';
import type { SectionFilterMode } from './sectionModel';
import { sectionPlaneName } from './sectionPlaneName';
import './SectionViewPanel.css';

export interface SectionViewPlaneOption {
  id: string;
  label: string;
}

export interface SectionViewItemOption {
  key: string;
  name: string;
}

export interface SectionViewPanelProps {
  /** Base planes, datum planes and the actual selected face, when one has been picked. */
  planes: readonly SectionViewPlaneOption[];
  planeId: string | null;
  picking?: boolean;
  onSelectPlane: (id: string) => void;
  onPickFace: () => void;
  offset: string;
  onOffsetChange: (value: string) => void;
  offsetProblem?: string | null;
  flipped: boolean;
  onFlip: () => void;
  onViewNormal: () => void;
  mode?: SectionFilterMode;
  onModeChange?: (mode: SectionFilterMode) => void;
  items?: readonly string[];
  availableItems?: readonly SectionViewItemOption[];
  pickingItems?: boolean;
  onTogglePickingItems?: () => void;
  onAddItem?: (key: string) => void;
  onRemoveItem?: (key: string) => void;
  /** Geometry or selection errors that prevent keeping this section view. */
  confirmReason?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  onTurnOff?: () => void;
}

/** A view-only inspector: its owner supplies preview state without editing the design. */
export function SectionViewPanel({
  planes,
  planeId,
  picking = false,
  onSelectPlane,
  onPickFace,
  offset,
  onOffsetChange,
  offsetProblem,
  flipped,
  onFlip,
  onViewNormal,
  mode = 'exclude',
  onModeChange,
  items = [],
  availableItems = [],
  pickingItems = false,
  onTogglePickingItems,
  onAddItem,
  onRemoveItem,
  confirmReason,
  onConfirm,
  onCancel,
  onTurnOff,
}: SectionViewPanelProps) {
  const id = useId();
  const planeSelectRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    planeSelectRef.current?.focus();
  }, []);
  const selected = planes.some(plane => plane.id === planeId);
  const reason = confirmReason || offsetProblem || (!selected ? 'Pick a plane or a planar face for the section.' : null);
  const groupLabel = mode === 'exclude' ? 'Items to exclude' : 'Items to include';
  const addLabel = mode === 'exclude' ? 'Add item to exclude' : 'Add item to include';
  const unselectedItems = availableItems.filter(item => !items.includes(item.key));
  return (
    <FeatureDialog
      title="Section view"
      className="cad-section-view-dialog"
      okLabel="Confirm section view"
      okDisabled={!!reason}
      okReason={reason}
      autoFocus={false}
      onOk={onConfirm}
      onCancel={onCancel}>
      <div className="cad-feature-tabs" role="tablist" aria-label="Section mode">
        <button type="button" role="tab" aria-selected={mode === 'exclude'} onClick={() => onModeChange?.('exclude')}>
          Exclude
        </button>
        <button type="button" role="tab" aria-selected={mode === 'include'} onClick={() => onModeChange?.('include')}>
          Include
        </button>
      </div>
      <ViewInfoBanner message={selected ? null : 'Select a plane, planar face, cylinder, cone, or mate connector.'} />
      <div
        className="cad-feature-selection cad-section-plane"
        role="group"
        aria-label="Section planes"
        data-active={picking || !selected ? '' : undefined}>
        <label htmlFor={`${id}-plane`}>Section planes</label>
        <span className="cad-section-plane-chip">
          <select
            ref={planeSelectRef}
            id={`${id}-plane`}
            aria-label="Section plane"
            value={selected ? planeId! : ''}
            onChange={event => onSelectPlane(event.target.value)}>
            <option value="" disabled>
              Pick a plane or planar face
            </option>
            {planes.map(plane => (
              <option key={plane.id} value={plane.id}>
                {plane.id === planeId ? sectionPlaneName(plane.label, offset, flipped) : plane.label}
              </option>
            ))}
          </select>
          <button type="button" aria-label="Flip plane" title="Flip plane" aria-pressed={flipped} onClick={onFlip}>
            ⇅
          </button>
        </span>
        <button type="button" aria-pressed={picking} onClick={onPickFace}>
          Pick planar face
        </button>
      </div>
      <div
        className="cad-feature-selection cad-section-items"
        role="group"
        aria-label={groupLabel}
        data-active={pickingItems ? '' : undefined}
        onClick={event => {
          if (event.target instanceof Element && event.target.closest('button, select, input')) return;
          onTogglePickingItems?.();
        }}>
        <small>{groupLabel}</small>
        {items.length > 0 && (
          <div className="cad-section-items-list">
            {items.map(key => {
              const label = availableItems.find(item => item.key === key)?.name ?? key;
              return (
                <span key={key} className="cad-feature-chip">
                  <span>{label}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${label}`}
                    onClick={event => {
                      event.stopPropagation();
                      onRemoveItem?.(key);
                    }}>
                    ×
                  </button>
                </span>
              );
            })}
          </div>
        )}
        {availableItems.length > 0 && (
          <select
            className="cad-feature-selection-pick"
            aria-label={addLabel}
            value=""
            disabled={unselectedItems.length === 0}
            onChange={event => {
              if (event.target.value) onAddItem?.(event.target.value);
            }}>
            <option value="" disabled>
              {unselectedItems.length === 0 ? 'All parts selected' : pickingItems ? 'Click parts in view or select…' : 'Select part…'}
            </option>
            {unselectedItems.map(item => (
              <option key={item.key} value={item.key}>
                {item.name}
              </option>
            ))}
          </select>
        )}
      </div>
      {picking && (
        <p role="status" className="cad-feature-hint">
          Click a planar face in the view.
        </p>
      )}
      {pickingItems && (
        <p role="status" className="cad-feature-hint">
          Click a part in the view to {mode === 'exclude' ? 'exclude' : 'include'} it.
        </p>
      )}
      <div className="cad-section-offset">
        <label htmlFor={`${id}-offset`}>Offset</label>
        <span className="cad-section-value">
          {/* Defining a variable is a design edit, so a view-only offset deliberately uses a native field. */}
          <input
            id={`${id}-offset`}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            value={offset}
            aria-invalid={offsetProblem ? true : undefined}
            aria-describedby={offsetProblem ? `${id}-offset-problem` : undefined}
            onChange={event => onOffsetChange(event.target.value)}
            onKeyDown={event => {
              // Composition and a held Enter must not count as the dialog's second confirmation key.
              if (event.key === 'Enter' && (event.repeat || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
          />
          <CadUnitSuffix text={offset} />
        </span>
      </div>
      {offsetProblem && (
        <p id={`${id}-offset-problem`} role="alert" className="cad-section-problem">
          {offsetProblem}
        </p>
      )}
      {confirmReason && confirmReason !== offsetProblem && (
        <p role="alert" className="cad-section-problem">
          {confirmReason}
        </p>
      )}
      <div className="cad-section-actions">
        <button type="button" disabled={!selected} onClick={onViewNormal}>
          View normal
        </button>
      </div>
      <p className="cad-feature-hint">The section stays on after you confirm.</p>
      {onTurnOff && (
        <button type="button" className="cad-section-off" onClick={onTurnOff}>
          Turn off section view
        </button>
      )}
    </FeatureDialog>
  );
}
