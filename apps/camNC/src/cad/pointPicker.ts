import { useCallback, useState } from 'react';
import type { CadConnectorPick } from './PartFeatureDialogs';

/** A sketch line being picked in the view, such as a Revolve's axis: of which part's sketch, and where it goes. */
interface LinePick {
  partId: string;
  picked: (lineId: string) => void;
}

/**
 * A mate connector being picked in the view for a dialog: the dialog starts it, the view's next click on a part gives
 * the point back once, and the dialog stops it with null when it closes. A sketch line is picked the same way.
 */
export function usePointPicker() {
  const [picker, setPicker] = useState<((pick: CadConnectorPick) => void) | null>(null);
  const start = useCallback((picked: ((pick: CadConnectorPick) => void) | null) => setPicker(() => picked), []);
  const onPick = useCallback(
    (pick: CadConnectorPick) => {
      setPicker(null);
      picker?.(pick);
    },
    [picker]
  );
  const [line, setLine] = useState<LinePick | null>(null);
  const startLine = useCallback((pick: LinePick | null) => setLine(pick), []);
  const onPickLine = useCallback(
    (lineId: string) => {
      setLine(null);
      line?.picked(lineId);
    },
    [line]
  );
  return {
    start,
    onPick: picker ? onPick : undefined,
    startLine,
    /** The part whose sketch lines the view offers while one is being picked. */
    linePartId: line?.partId ?? null,
    onPickLine: line ? onPickLine : undefined,
  };
}
