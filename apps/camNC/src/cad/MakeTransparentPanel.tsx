import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

const kUnsupported = 'Not available yet';

/**
 * The Part menu's Make transparent panel, as the reference opens it: the parts picked are drawn see-through until it's
 * closed or Exit make transparent is chosen. Its other controls are shown greyed until camNC has them. It opens over
 * the view, where the other dialogs open, though the Parts list starts it.
 */
export function MakeTransparentPanel({ onClose }: { onClose: () => void }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => setHost(window.document.querySelector<HTMLElement>('.cad-editor main.cad-drawing')), []);
  const panel = (
    <div role="dialog" aria-label="Make transparent" className="cad-feature-dialog cad-make-transparent">
      <div className="cad-feature-dialog-head">
        <h3>Make transparent</h3>
        <button type="button" className="cad-feature-cancel" aria-label="Exit make transparent" onClick={onClose}>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      <div className="cad-feature-dialog-body">
        <fieldset>
          <legend>Transparency</legend>
          <label title={kUnsupported}>
            <input type="checkbox" disabled /> Select transparent geometry
          </label>
          <label title={kUnsupported}>
            <span className="sr-only">Transparency</span>
            <input type="range" min={0} max={100} defaultValue={70} disabled aria-label="Transparency" />
          </label>
        </fieldset>
        <fieldset>
          <legend>Component</legend>
          <label title={kUnsupported}>
            Expand: distance <input type="range" min={0} max={100} defaultValue={0} disabled aria-label="Expand distance" />
          </label>
        </fieldset>
      </div>
    </div>
  );
  // Until the view is found, in place, so the panel shows at once.
  return host ? createPortal(panel, host) : panel;
}
