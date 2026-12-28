import React from 'react';
import { useStore } from '../store/store';
import { getCutZRange } from './depthInspection';
import { getPlasmaColor } from './toolpathColors';

/**
 * Formats a number to a fixed number of decimal places
 * and removes trailing zeros
 */
function formatNumber(value: number, decimals = 2): string {
  const formatted = value.toFixed(decimals).replace(/\.?0+$/, '');
  return formatted === '-0' ? '0' : formatted;
}

function ZDepthLegendForRange({ minZ, maxZ }: { minZ: number; maxZ: number }) {
  if (!Number.isFinite(minZ) || !Number.isFinite(maxZ)) {
    return null;
  }

  const range = maxZ - minZ;
  if (Math.abs(range) <= 1e-6) {
    const swatchColor = `#${getPlasmaColor(0).getHexString()}`;
    return (
      <div className="z-depth-legend">
        <div className="text-center font-bold text-sm mb-3">Z Depth Visualization</div>
        <div className="flex flex-col w-full px-2">
          <div
            className="h-8 w-full rounded-md shadow-inner"
            style={{
              backgroundColor: swatchColor,
              border: '1px solid rgba(0,0,0,0.1)',
            }}
          />
          <div className="text-center mt-2 text-xs font-medium">{formatNumber(minZ)} mm · Single cut depth</div>
        </div>
      </div>
    );
  }

  // Generate intermediate values for tick marks (3 intermediate values)
  const intermediateValues = [minZ + range * 0.25, minZ + range * 0.5, minZ + range * 0.75];

  // Same colors as the toolpath views.
  const gradientColors = Array.from({ length: 11 }, (_, i) => `#${getPlasmaColor(i / 10).getHexString()} ${i * 10}%`).join(', ');

  return (
    <div className="z-depth-legend">
      <div className="text-center font-bold text-sm mb-3">Z Depth Visualization</div>
      <div className="flex flex-col w-full px-2">
        <div
          className="h-8 w-full rounded-md shadow-inner relative"
          style={{
            background: `linear-gradient(to right, ${gradientColors})`,
            border: '1px solid rgba(0,0,0,0.1)',
          }}>
          {/* Tick marks for intermediate values */}
          {intermediateValues.map((value, index) => {
            const position = ((value - minZ) / range) * 100;
            return <div key={index} className="absolute top-full h-2 border-l border-gray-400" style={{ left: `${position}%` }} />;
          })}
        </div>

        {/* Value labels */}
        <div className="flex justify-between mt-2 text-xs">
          <div className="text-left font-medium">
            <span>{formatNumber(minZ)} mm</span>
            <div className="text-gray-500 text-[10px]">Max Depth</div>
          </div>

          {intermediateValues.map((value, index) => (
            <div key={index} className="text-center">
              <span>{formatNumber(value)}</span>
            </div>
          ))}

          <div className="text-right font-medium">
            <span>{formatNumber(maxZ)} mm</span>
            <div className="text-gray-500 text-[10px]">Min Depth</div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Component to display a z-depth color legend
 */
export const ZDepthLegend: React.FC = () => {
  const toolpath = useStore(s => s.toolpath);
  if (!toolpath) {
    return null;
  }
  // Colors spread over the cutting depths, as in the toolpath views.
  const { min, max } = getCutZRange(toolpath);
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return null;
  }
  return <ZDepthLegendForRange minZ={min} maxZ={max} />;
};
