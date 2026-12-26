import '@/style.css';
import { DEFAULT_SETTINGS, validateCamSettings } from '@wbcnc/cam';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { kDefaultVBit, kVBits, type CarvingV1 } from '@/cam/carving';
import { useToolLibrary, type StoredBit } from '@/cam/toolLibrary';
import { CarveSettingsPanel } from './CarveSettingsPanel';

function makeCarving(overrides: Partial<CarvingV1> = {}): CarvingV1 {
  return {
    items: [],
    maxDepth: 3,
    vBit: kDefaultVBit,
    clearWithFlat: true,
    region: [],
    ...overrides,
  };
}

describe('CarveSettingsPanel', () => {
  beforeEach(() => {
    useToolLibrary.setState({ bits: [], imports: [] });
  });
  afterEach(() => {
    cleanup();
    useToolLibrary.setState({ bits: [], imports: [] });
  });

  it('keeps built-in kVBits option values as numeric strings and lists library V-bits with lib:<id>', () => {
    const libraryBits: StoredBit[] = [
      {
        id: 'v-45',
        source: 'custom',
        number: 14, // Shares number with kDefaultVBit; must select cleanly via lib:v-45 without colliding.
        diameter: 6,
        shape: 'v',
        angle: 45,
        tipDiameter: 0.4,
        name: '45° Engraving V-bit',
        feed: 900,
        plungeFeed: 220,
        rpm: 16000,
        stepdown: 1.2,
        flutes: 2,
        fluteLength: 12,
        stickout: 25,
        guid: 'guid-v45',
      },
      {
        id: 'flat-ignored',
        source: 'custom',
        number: 1,
        diameter: 6,
        shape: 'flat',
        name: 'Flat 6 mm',
      },
    ];
    useToolLibrary.setState({ bits: libraryBits });

    const onCarving = vi.fn();
    render(
      <CarveSettingsPanel
        carving={makeCarving()}
        size={{ w: 300, h: 140 }}
        thickness={18}
        flatBitName="1/4 upcut"
        taped
        onCarving={onCarving}
        onBoard={() => {}}
        onSelect={() => {}}
        onClose={() => {}}
      />
    );

    const select = screen.getByLabelText('V-bit') as HTMLSelectElement;
    const optionValues = Array.from(select.options).map(opt => opt.value);
    for (const bit of kVBits) {
      expect(optionValues).toContain(String(bit.number));
    }
    expect(optionValues).toContain('lib:v-45');
    expect(optionValues).not.toContain('lib:flat-ignored');
    expect(select.value).toBe('14');

    fireEvent.change(select, { target: { value: 'lib:v-45' } });
    expect(onCarving).toHaveBeenCalledTimes(1);
    const updated = onCarving.mock.calls[0]![0] as CarvingV1;
    expect(updated.vBit).toMatchObject({
      number: 14,
      diameter: 6,
      shape: 'v',
      angle: 45,
      tipDiameter: 0.4,
      name: '45° Engraving V-bit',
      feed: 900,
      plungeFeed: 220,
      rpm: 16000,
      stepdown: 1.2,
      flutes: 2,
      fluteLength: 12,
      stickout: 25,
      guid: 'guid-v45',
    });
    expect(() => validateCamSettings({ ...DEFAULT_SETTINGS, tools: [updated.vBit] })).not.toThrow();

    // Re-rendering with that library V-bit active selects lib:v-45, not built-in '14'.
    cleanup();
    render(
      <CarveSettingsPanel
        carving={makeCarving({ vBit: updated.vBit })}
        size={{ w: 300, h: 140 }}
        thickness={18}
        flatBitName="1/4 upcut"
        taped
        onCarving={onCarving}
        onBoard={() => {}}
        onSelect={() => {}}
        onClose={() => {}}
      />
    );
    expect((screen.getByLabelText('V-bit') as HTMLSelectElement).value).toBe('lib:v-45');
  });

  it('sanitizes missing or invalid angle and tipDiameter for validateTool', () => {
    const malformed: StoredBit = {
      id: 'bad-v',
      source: 'library',
      number: 21,
      diameter: 6,
      shape: 'v',
      angle: 180,
      tipDiameter: 8,
      name: 'Malformed V',
      feed: 750,
      plungeFeed: 180,
      rpm: 15000,
    };
    const missing: StoredBit = {
      id: 'missing-v',
      source: 'custom',
      number: 22,
      diameter: 4,
      shape: 'v',
      name: 'Defaulted V',
    };
    useToolLibrary.setState({ bits: [malformed, missing] });

    const onCarving = vi.fn();
    render(
      <CarveSettingsPanel
        carving={makeCarving()}
        size={{ w: 300, h: 140 }}
        thickness={18}
        flatBitName="1/4 upcut"
        taped
        onCarving={onCarving}
        onBoard={() => {}}
        onSelect={() => {}}
        onClose={() => {}}
      />
    );

    const select = screen.getByLabelText('V-bit') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'lib:bad-v' } });
    const normalized = (onCarving.mock.calls[0]![0] as CarvingV1).vBit;
    expect(normalized.angle).toBe(90);
    expect(normalized.tipDiameter).toBe(0);
    expect(normalized.feed).toBe(750);
    expect(normalized.plungeFeed).toBe(180);
    expect(normalized.rpm).toBe(15000);
    expect(() => validateCamSettings({ ...DEFAULT_SETTINGS, tools: [normalized] })).not.toThrow();

    fireEvent.change(select, { target: { value: 'lib:missing-v' } });
    const defaulted = (onCarving.mock.calls[1]![0] as CarvingV1).vBit;
    expect(defaulted.angle).toBe(90);
    expect(defaulted.tipDiameter).toBe(0);
    expect(() => validateCamSettings({ ...DEFAULT_SETTINGS, tools: [defaulted] })).not.toThrow();
  });

  it('selects custom:active for an unlisted active carving.vBit and includes tipDiameter in flatFrom', () => {
    const unlisted = {
      number: 99,
      diameter: 6,
      shape: 'v' as const,
      angle: 90,
      tipDiameter: 1.5,
      name: '90° Flat-Tip V-bit',
      feed: 900,
      plungeFeed: 200,
      rpm: 18000,
    };
    render(
      <CarveSettingsPanel
        carving={makeCarving({ vBit: unlisted, maxDepth: 2 })}
        size={{ w: 300, h: 140 }}
        thickness={18}
        flatBitName="1/4 upcut"
        taped
        onCarving={() => {}}
        onBoard={() => {}}
        onSelect={() => {}}
        onClose={() => {}}
      />
    );

    const select = screen.getByLabelText('V-bit') as HTMLSelectElement;
    expect(select.value).toBe('custom:active');
    expect(select.selectedOptions[0]?.textContent).toBe('90° Flat-Tip V-bit');

    // flatFrom = tipDiameter (1.5) + 2 * (min(maxDepth=2, cone=2.25) / tan(45°)) = 1.5 + 4.0 = 5.5 mm
    expect(screen.getByText(/Strokes wider than 5\.5 mm get a flat bottom/)).toBeTruthy();
  });
});
