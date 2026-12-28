/** Work offsets throughout the app are in mm, regardless of the controller's current unit mode. */
export function workOffsetCommand(offset: Partial<Record<'x' | 'y' | 'z', number>>, coordinateSystem = 0): string {
  if (!Number.isInteger(coordinateSystem) || coordinateSystem < 0) {
    throw new RangeError('Work coordinate system index must be a non-negative integer.');
  }
  const axes: string[] = [];
  for (const axis of ['x', 'y', 'z'] as const) {
    const value = offset[axis];
    if (value === undefined) continue;
    if (!Number.isFinite(value)) {
      throw new RangeError(`Work offset ${axis.toUpperCase()} coordinate must be a finite number.`);
    }
    axes.push(`${axis.toUpperCase()}${value.toFixed(3)}`);
  }
  return `G21 G10 L2 P${coordinateSystem} ${axes.join(' ')}`;
}
