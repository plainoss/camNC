export interface HeadingError {
  errorId: string;
  text: string;
}

/**
 * Validation messages for the selected board's heading fields, rendered in an overlay strip right below
 * SelectedBoardHead so Fit, Offcut, and inputs never wrap or clip and the drawing scroller height stays invariant.
 */
export function SelectedBoardErrorRow({ errors }: { errors: HeadingError[] }) {
  if (!errors.length) return null;
  return (
    <div
      data-board-head-errors
      className="pointer-events-auto absolute inset-x-0 top-0 z-20 flex flex-wrap items-center gap-x-4 gap-y-0.5 border-b border-destructive/30 bg-surface-container-high/95 px-3 py-1 shadow-elevation-1 backdrop-blur-sm">
      {errors.map(e => (
        <p key={e.errorId} id={e.errorId} role="alert" className="text-xs text-destructive">
          {e.text}
        </p>
      ))}
    </div>
  );
}
