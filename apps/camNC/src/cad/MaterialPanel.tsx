import type { CadPartMaterial } from '@wbcnc/cad';
import { useId, useState } from 'react';
import { FeatureDialog } from './FeatureDialog';
import { densityText, findMaterials, kMaterialLibrary } from './materialLibrary';
import './materialPanel.css';

const isLibraryMaterial = (material?: CadPartMaterial | null) =>
  !!material && kMaterialLibrary.some(entry => entry.name === material.name && entry.density === material.density);

/**
 * Assign material: a part's material picked from the library (searched by name or category) or entered as a custom
 * name and density. Its density and its other properties show once one is chosen; OK assigns it, which changes
 * nothing in the design's steps.
 */
export function MaterialPanel({
  partName,
  material,
  onAssign,
  onClose,
}: {
  partName: string;
  material?: CadPartMaterial;
  /** The material chosen, or null for none. */
  onAssign: (material: CadPartMaterial | null) => void;
  onClose: () => void;
}) {
  const id = useId();
  const initialSource = material && !isLibraryMaterial(material) ? 'custom' : 'library';
  const [source, setSource] = useState<'library' | 'custom'>(initialSource);
  const [chosen, setChosen] = useState<CadPartMaterial | null>(material ?? null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [customName, setCustomName] = useState(initialSource === 'custom' && material ? material.name : '');
  const [customDensityRaw, setCustomDensityRaw] = useState(initialSource === 'custom' && material ? String(material.density) : '');

  const found = findMaterials(query);
  const choose = (next: CadPartMaterial | null) => {
    setChosen(next);
    setOpen(false);
    setQuery('');
  };

  const trimmedName = customName.trim();
  const trimmedDensity = customDensityRaw.trim();
  const bothEmpty = trimmedName === '' && trimmedDensity === '';
  const parsedDensity = trimmedDensity === '' ? Number.NaN : Number(trimmedDensity);
  const validDensity = Number.isFinite(parsedDensity) && parsedDensity > 0;
  const customProblem = bothEmpty
    ? null
    : trimmedName === ''
      ? 'Enter a material name.'
      : !validDensity
        ? 'Enter a positive density in kg/m³.'
        : null;
  const customMaterial: CadPartMaterial | null = !bothEmpty && !customProblem ? { name: trimmedName, density: parsedDensity } : null;

  const activeMaterial = source === 'library' ? chosen : customMaterial;
  const okDisabled = source === 'custom' && customProblem !== null;

  return (
    <FeatureDialog
      title={`Material · ${partName}`}
      className="cad-material-panel"
      okDisabled={okDisabled}
      okReason={okDisabled ? customProblem : null}
      onOk={() => onAssign(activeMaterial)}
      onCancel={onClose}>
      <div className="cad-feature-tabs" role="tablist" aria-label="Material source">
        <button
          type="button"
          role="tab"
          aria-selected={source === 'library'}
          onClick={() => {
            setSource('library');
            setOpen(false);
          }}>
          Library
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={source === 'custom'}
          onClick={() => {
            setSource('custom');
            setOpen(false);
          }}>
          Custom
        </button>
      </div>
      {source === 'library' ? (
        <>
          <p className="cad-material-library">Material library</p>
          <button type="button" className="cad-material-pick" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
            {chosen?.name ?? '- None -'}
          </button>
          {open && (
            <div className="cad-material-menu">
              <input
                type="text"
                aria-label="Search by material or category"
                placeholder="Search by material or category"
                autoFocus
                value={query}
                onKeyDown={event => event.stopPropagation()}
                onChange={event => setQuery(event.target.value)}
              />
              <ul role="listbox" aria-label="Materials">
                {!query.trim() && (
                  <li role="option" aria-selected={!chosen} onClick={() => choose(null)}>
                    - None - <small>(Density {densityText(0)} kg/m³)</small>
                  </li>
                )}
                {found.map(entry => (
                  <li
                    key={entry.name}
                    role="option"
                    aria-selected={chosen?.name === entry.name}
                    onClick={() => choose({ name: entry.name, density: entry.density })}>
                    {entry.name} <small>(Density {densityText(entry.density)} kg/m³)</small>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : (
        <>
          <label className="cad-number-field" htmlFor={`${id}-name`}>
            <span>Material name</span>
            <input
              id={`${id}-name`}
              type="text"
              aria-label="Material name"
              aria-invalid={customProblem !== null && trimmedName === '' ? true : undefined}
              placeholder="e.g. Baltic Birch"
              value={customName}
              onChange={event => setCustomName(event.target.value)}
            />
          </label>
          <label className="cad-number-field" htmlFor={`${id}-density`}>
            <span>Density (kg/m³)</span>
            <input
              id={`${id}-density`}
              type="text"
              inputMode="decimal"
              aria-label="Density (kg/m³)"
              aria-invalid={customProblem !== null && trimmedName !== '' && !validDensity ? true : undefined}
              placeholder="e.g. 680"
              value={customDensityRaw}
              onChange={event => setCustomDensityRaw(event.target.value)}
            />
          </label>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={() => {
                setCustomName('');
                setCustomDensityRaw('');
                setChosen(null);
              }}>
              Clear
            </button>
          </div>
          {customProblem && (
            <p role="alert" className="cad-variable-problem">
              {customProblem}
            </p>
          )}
        </>
      )}
      {activeMaterial ? (
        <dl className="cad-material-properties" aria-label="Material properties">
          <dt>Name</dt>
          <dd>{activeMaterial.name}</dd>
          <dt>Density (kg/m³)</dt>
          <dd>{activeMaterial.density}</dd>
          {["Poisson's ratio", "Young's modulus (Pa)", 'Tensile strength (Pa)', 'Yield strength (Pa)'].map(name => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>0</dd>
            </div>
          ))}
        </dl>
      ) : (
        !(source === 'custom' && customProblem) && <p className="cad-feature-hint">No material assigned</p>
      )}
    </FeatureDialog>
  );
}
