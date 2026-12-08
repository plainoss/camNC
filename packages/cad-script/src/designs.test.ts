import { readdirSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseCadDocument } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { fullCadReport, fullReportText, type CadFullReport } from './fullReport';

// Saved designs, each checked against the full report kept next to it. See the README's "Golden reports".
const folder = fileURLToPath(new URL('../fixtures/designs/', import.meta.url));
const designs = readdirSync(folder)
  .filter(file => file.endsWith('.json') && !file.endsWith('.report.json'))
  .sort();
const update = process.env.UPDATE_GOLDENS === '1';
const fullCamAll = update || process.env.FULL_GOLDEN_CAM === '1';

/**
 * Representative fixtures checked with full per-part toolpath planning and nested board planning.
 * Every other fixture still checks all CAD features, sketches, bodies, CAM feature extraction,
 * assembly, spatial history, errors, and non-toolpath warnings against its golden report without
 * repeating redundant CAM planning across near-duplicate cabinet/furniture fixtures.
 */
const kFullCamDesigns = new Set([
  'bracket.json',
  'corbel.json',
  'cupboard.json',
  'divided-tray.json',
  'extrude-sketch-apart.json',
  'face-extrusion-bracket.json',
  'fillet-picked-regions.json',
  'finger-joint-face-sketch.json',
  'fitted-joints.json',
  'furniture-original-frame-stool.json',
  'plate.json',
  'radial-stool.json',
  'shelf-mirror-face.json',
  'stool-two-sided-joints.json',
  'studio-steps.json',
  'task-start-bookshelf.json',
  'tray.json',
]);

// Warnings produced exclusively by per-part toolpath planning in inspect.ts.
const kToolpathWarningCodes = new Set(['toolpath-missing', 'relief-bit', 'corner-unreachable', 'toolpath-blocked']);

function stripCamPlanning(report: CadFullReport): CadFullReport {
  return {
    ...report,
    warnings: report.warnings.filter(warning => !kToolpathWarningCodes.has(warning.code)),
    bodies: report.bodies.map(({ toolpaths: _toolpaths, ...body }) => body),
    boards: [],
  };
}

describe('saved designs', () => {
  it('are there', () => expect(designs.length).toBeGreaterThan(0));

  it.each(designs)(
    '%s matches its golden report',
    async file => {
      const document = parseCadDocument(JSON.parse(await readFile(`${folder}${file}`, 'utf8')));
      const withCam = fullCamAll || kFullCamDesigns.has(file);
      const report = await fullCadReport(document, undefined, withCam ? {} : { toolpaths: false, boards: false });
      const text = fullReportText(report);
      const golden = `${folder}${file.replace(/\.json$/, '.report.json')}`;
      if (update) return writeFile(golden, text);
      const expected = await readFile(golden, 'utf8').catch(() => null);
      if (expected === null)
        throw new Error(
          `No golden report for ${file}. Create it with "UPDATE_GOLDENS=1 pnpm --filter @wbcnc/cad-script exec vitest run designs", then review it.`
        );
      const expectedReport = withCam ? JSON.parse(expected) : stripCamPlanning(JSON.parse(expected) as CadFullReport);
      // Parsed, so a failure shows the fields that differ rather than one long line.
      expect(JSON.parse(text), `${file} no longer matches its golden report; rerun with UPDATE_GOLDENS=1 if that is intended`).toEqual(
        expectedReport
      );
      // The text too, so a golden edited by hand into another order or rounding is caught.
      expect(text).toBe(withCam ? expected : fullReportText(expectedReport));
    },
    60_000
  );
});
