import { useEffect, useRef } from 'react';

/** The dimension, fillet and conic rho inputs, each focused with its text selected when its edit opens. */
export function useSketchValueInputFocus(dimension: string | null, filletEditing: boolean, conicEditing: string | null) {
  const dimensionInput = useRef<HTMLInputElement>(null);
  const filletInput = useRef<HTMLInputElement>(null);
  const rhoInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!dimension) return;
    dimensionInput.current?.focus();
    dimensionInput.current?.select();
  }, [dimension]);
  useEffect(() => {
    if (filletEditing) {
      filletInput.current?.focus();
      filletInput.current?.select();
    }
  }, [filletEditing]);
  useEffect(() => {
    if (conicEditing) {
      rhoInput.current?.focus();
      rhoInput.current?.select();
    }
  }, [conicEditing]);
  return { dimensionInput, filletInput, rhoInput };
}
