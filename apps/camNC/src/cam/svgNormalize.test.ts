import { describe, expect, it } from 'vitest';
import { outlineArt } from './carvingOutline';
import { minPositiveAxisScale, normalizeSvgForOutline } from './svgNormalize';

function parseSvg(svgText: string): Element {
  return new DOMParser().parseFromString(svgText, 'image/svg+xml').documentElement;
}

describe('svgNormalize', () => {
  it('computes conservative positive scale from 2D matrices and returns 0 when singular', () => {
    expect(minPositiveAxisScale([1, 0, 0, 1, 10, 20])).toBeCloseTo(1, 6);
    expect(minPositiveAxisScale([0.05, 0, 0, 0.05, 0, 0])).toBeCloseTo(0.05, 6);
    expect(minPositiveAxisScale([20, 0, 0, 20, 0, 0])).toBeCloseTo(20, 6);
    expect(minPositiveAxisScale([0.05, 0, 0, 1, 0, 0])).toBeCloseTo(0.05, 6);
    expect(minPositiveAxisScale([0, 0, 0, 0, 0, 0])).toBe(0);
    expect(minPositiveAxisScale([1, 0, 0, 0, 0, 0])).toBe(0);
    expect(minPositiveAxisScale([NaN, 0, 0, 1, 0, 0])).toBe(0);
  });

  it('accumulates nested transform scale for downscaled and upscaled groups', async () => {
    const downscaled = parseSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
        '<g transform="scale(0.05)"><path id="down" d="M200 200 H1800 V1800 H200 Z" fill="none" stroke="#000" stroke-width="1"/></g>' +
        '</svg>'
    );
    normalizeSvgForOutline(downscaled, 100, 100, 100, 100);
    expect(Number(downscaled.querySelector('#down')?.getAttribute('stroke-width'))).toBeCloseTo(32, 4);

    // Full rasterization recovers the closed square outline when scaled down 20x.
    const downOutlined = await outlineArt(
      {
        kind: 'svg',
        fileName: 'downscaled.svg',
        svg:
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
          '<g transform="scale(0.05)"><rect x="200" y="200" width="1600" height="1600" fill="none" stroke="#000" stroke-width="1"/></g>' +
          '</svg>',
      },
      20
    );
    expect(downOutlined.region).toHaveLength(2);

    // Under scale(20), 0.01 * 20 = 0.2 < 1.6 -> boosted to 1.6 / 20 = 0.08 (not 1.6!), while 0.1 * 20 = 2.0 stays 0.1.
    const upscaled = parseSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
        '<g transform="scale(20)">' +
        '<path id="tiny" d="M1 1 H4" fill="none" stroke="#000" stroke-width="0.01"/>' +
        '<path id="enough" d="M1 2 H4" fill="none" stroke="#000" stroke-width="0.1"/>' +
        '</g>' +
        '</svg>'
    );
    normalizeSvgForOutline(upscaled, 100, 100, 100, 100);
    expect(Number(upscaled.querySelector('#tiny')?.getAttribute('stroke-width'))).toBeCloseTo(0.08, 4);
    expect(upscaled.querySelector('#enough')?.getAttribute('stroke-width')).toBe('0.1');
  });

  it('skips stroke clamping/boosting when local scale is 0 (scale(0) or singular matrix)', () => {
    const root = parseSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
        '<g transform="scale(0)"><path id="zero-scale" d="M0 0 H10" stroke="#000" stroke-width="0.1"/></g>' +
        '<g transform="matrix(0 0 0 0 10 10)"><path id="singular" d="M0 0 H10" style="stroke:#000;stroke-width:0.1"/></g>' +
        '</svg>'
    );
    normalizeSvgForOutline(root, 100, 100, 100, 100);
    expect(root.querySelector('#zero-scale')?.getAttribute('stroke-width')).toBe('0.1');
    expect(root.querySelector('#singular')?.getAttribute('style')).toBe('stroke:#000;stroke-width:0.1');
  });

  it('tracks inherited stroke and stroke-opacity across nested transformed groups and nested <svg>/<a>', () => {
    const root = parseSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
        '<g stroke="#000" stroke-opacity="0.8">' +
        '<g transform="scale(0.05)"><path id="inherited" d="M0 0 H2000"/></g>' +
        '<a transform="scale(0.1)"><path id="link-child" d="M0 0 H1000"/></a>' +
        '<g transform="scale(0.05)"><path id="none-override" stroke="none" d="M0 0 H2000"/></g>' +
        '</g>' +
        '<g stroke="#000" stroke-opacity="0"><g transform="scale(0.05)"><path id="zero-op" d="M0 0 H2000"/></g></g>' +
        '<svg x="0" y="0" width="50" height="50" viewBox="0 0 1000 1000"><path id="nested-svg" stroke="#000" d="M100 100 H900"/></svg>' +
        '</svg>'
    );
    normalizeSvgForOutline(root, 100, 100, 100, 100);
    expect(Number(root.querySelector('#inherited')?.getAttribute('stroke-width'))).toBeCloseTo(32, 4);
    expect(Number(root.querySelector('#link-child')?.getAttribute('stroke-width'))).toBeCloseTo(16, 4);
    expect(root.querySelector('#none-override')?.getAttribute('stroke-width')).toBeNull();
    expect(root.querySelector('#zero-op')?.getAttribute('stroke-width')).toBeNull();
    expect(Number(root.querySelector('#nested-svg')?.getAttribute('stroke-width'))).toBeCloseTo(32, 4);
  });

  it('expands <use href> and <use xlink:href> with <symbol>, special IDs, and inherited stroke without mutating <defs>', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">' +
      '<defs>' +
      '<symbol id="1:icon.a" viewBox="0 0 1000 1000"><rect id="inner-id" x="100" y="100" width="800" height="800" fill="none" stroke-width="2"/></symbol>' +
      '<g id="plain:shape"><rect x="0" y="0" width="20" height="20" fill="none"/></g>' +
      '</defs>' +
      '<use href="#1:icon.a" x="10" y="10" width="40" height="40" stroke="#000" vector-effect="non-scaling-stroke"/>' +
      '<use xlink:href="#plain:shape" x="60" y="15" stroke="#000" stroke-width="0.2"/>' +
      '</svg>';

    const root = parseSvg(svg);
    normalizeSvgForOutline(root, 100, 100, 100, 100);

    // Templates inside <defs> stay pristine; no <use> remains unexpanded.
    expect(root.querySelectorAll('use')).toHaveLength(0);
    const defsSymbol = root.querySelector('defs symbol');
    expect(defsSymbol?.getAttribute('id')).toBe('1:icon.a');
    expect(defsSymbol?.querySelector('rect')?.getAttribute('stroke-width')).toBe('2');
    expect(defsSymbol?.querySelector('rect')?.getAttribute('id')).toBe('inner-id');

    // <symbol> expanded into nested <svg> with stripped IDs and scaled stroke-width (40 / 1000 = 0.04 -> 1.6 / 0.04 = 40).
    const expandedSvg = root.querySelector('g > svg');
    expect(expandedSvg).toBeTruthy();
    expect(expandedSvg?.getAttribute('id')).toBeNull();
    expect(expandedSvg?.getAttribute('width')).toBe('40');
    expect(expandedSvg?.getAttribute('height')).toBe('40');
    expect(expandedSvg?.getAttribute('viewBox')).toBe('0 0 1000 1000');
    expect(expandedSvg?.parentElement?.getAttribute('vector-effect')).toBeNull();
    const expandedRect = expandedSvg?.querySelector('rect');
    expect(expandedRect?.getAttribute('id')).toBeNull();
    expect(Number(expandedRect?.getAttribute('stroke-width'))).toBeCloseTo(40, 4);

    // xlink:href group clone inherits stroke and boosts stroke-width.
    const secondWrapper = root.querySelectorAll(':scope > g')[1];
    expect(secondWrapper?.getAttribute('transform')).toContain('translate(60 15)');
    expect(Number(secondWrapper?.querySelector('rect')?.getAttribute('stroke-width'))).toBeCloseTo(1.6, 4);

    // End-to-end rasterization traces both expanded shapes cleanly.
    const outlined = await outlineArt({ kind: 'svg', svg, fileName: 'use-symbol.svg' }, 20);
    expect(outlined.region.length).toBeGreaterThanOrEqual(4);
  });

  it('guards against cyclic <use> references without infinite recursion', () => {
    const root = parseSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
        '<defs>' +
        '<g id="a"><use href="#b"/></g>' +
        '<g id="b"><use href="#a"/></g>' +
        '<g id="self"><rect width="10" height="10"/><use href="#self"/></g>' +
        '</defs>' +
        '<use href="#a"/>' +
        '<use href="#self"/>' +
        '</svg>'
    );
    expect(() => normalizeSvgForOutline(root, 100, 100, 100, 100)).not.toThrow();
    expect(Array.from(root.querySelectorAll('use')).filter(u => !u.closest('defs'))).toHaveLength(0);
    expect(root.querySelectorAll(':scope > g rect')).toHaveLength(1);
  });
});
