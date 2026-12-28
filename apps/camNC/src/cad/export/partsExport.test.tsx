import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { addCircle, addPartCopy, createCadDocument, createCadPart, createPlateDocument, designSteps, type CadDocument } from '@wbcnc/cad';
import { loadStl } from '@wbcnc/cam';
import { userEvent } from '@vitest/browser/context';
import { afterEach, expect, it, vi } from 'vitest';
import { PartsList } from '../PartsList';
import { saveShownState } from '../shownState';
import { ExportDialog } from './ExportDialog';
import { StudioExportButton } from './StudioExportButton';
import '../cad.css';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Captures what the browser is handed to download instead of saving it. */
function captureDownloads() {
  const files: { name: string; text: Promise<string>; bytes: Promise<Uint8Array> }[] = [];
  const blobs = new Map<string, Blob>();
  vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
    const url = `blob:test/${blobs.size}`;
    blobs.set(url, blob as Blob);
    return url;
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    const blob = blobs.get(this.href)!;
    files.push({
      name: this.download,
      text: blob.text(),
      bytes: blob.arrayBuffer().then(buf => new Uint8Array(buf)),
    });
  });
  return files;
}

/** A plate and a shelf, the plate with one copy beside it. */
function design(): CadDocument {
  const plate = createPlateDocument({ name: 'Box', width: 120, height: 80, thickness: 18 });
  const shelf = {
    ...createCadPart('Shelf', 12),
    placement: { position: [0, 200, 0] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number] },
  };
  const withShelf = { ...plate, parts: [...plate.parts, shelf] };
  return addPartCopy(withShelf, plate.parts[0]!.id, { offset: { position: [300, 0, 0], rotation: [0, 0, 0, 1] } }).document;
}
const products = (text: string) => [...text.matchAll(/=PRODUCT\('([^']*)'/g)].map(match => match[1]);

it('exports one part, or one copy, from its row in the Parts list', async () => {
  const document = design();
  const files = captureDownloads();
  const [plate] = document.parts;
  const copyId = plate!.copies![0]!.id;
  render(
    <PartsList
      rows={[
        { key: plate!.id, part: plate!, name: plate!.name },
        { key: `${plate!.id}/${copyId}`, part: plate!, name: 'Plate copy' },
      ]}
      document={document}
      hidden={false}
      studio
      selectedKey={undefined}
      hiddenParts={new Set()}
      onToggleHidden={() => undefined}
      trouble={() => null}
      onPick={() => undefined}
      onRename={() => undefined}
    />
  );
  fireEvent.contextMenu(screen.getByRole('button', { name: new RegExp(`^${plate!.name}(?! copy)`) }), { clientX: 10, clientY: 10 });
  await userEvent.click(screen.getByRole('menuitem', { name: 'Export…' }));
  const dialog = screen.getByRole('dialog', { name: 'Export parts' });
  expect(within(dialog).getByRole<HTMLSelectElement>('combobox', { name: 'Format' }).value).toBe('step');
  expect(within(dialog).queryByRole('checkbox', { name: 'Include construction geometry' })).toBeNull();
  await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
  expect(files.map(file => file.name)).toEqual([`${plate!.name}.step`]);
  expect(products(await files[0]!.text)).toEqual([plate!.name]);

  fireEvent.contextMenu(screen.getByRole('button', { name: /^Plate copy/ }), { clientX: 10, clientY: 10 });
  await userEvent.click(screen.getByRole('menuitem', { name: 'Export…' }));
  await userEvent.click(within(screen.getByRole('dialog', { name: 'Export parts' })).getByRole('button', { name: 'Download' }));
  const copy = await files[1]!.text;
  expect(files[1]!.name).toBe('Plate copy.step');
  expect(products(copy)).toHaveLength(1);
  // The copy sits 300 mm along x.
  expect(copy).toMatch(/CARTESIAN_POINT\('',\(3\d\d\./);
});

it('exports every shown part of the studio from Export…, in the unit picked', async () => {
  const document = design();
  const files = captureDownloads();
  const shelf = document.parts[1]!;
  saveShownState(document.id, { hiddenParts: [shelf.id], featureVisibility: {} });
  render(<StudioExportButton design={() => document} />);
  await userEvent.click(screen.getByRole('button', { name: 'Export…' }));
  const dialog = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Units' }), 'in');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
  expect(files.map(file => file.name)).toEqual(['Box.step']);
  const text = await files[0]!.text;
  // The plate and its copy; the hidden shelf is left out.
  expect(products(text)).toHaveLength(2);
  expect(products(text)).not.toContain('Shelf');
  expect(text).toContain("CONVERSION_BASED_UNIT('INCH'");
});

it('names the parts a studio export leaves out, and downloads the rest only when asked again', async () => {
  const source = design();
  const broken = { ...createCadPart('Broken', 12), sketch: { id: 'broken-sketch', entities: [], constraints: [] } };
  const document = { ...source, parts: [...source.parts, broken] };
  const files = captureDownloads();
  render(<StudioExportButton design={() => document} />);
  await userEvent.click(screen.getByRole('button', { name: 'Export…' }));
  const dialog = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
  expect(within(dialog).getByRole('alert').textContent).toMatch(/left out:.*Broken/);
  expect(files).toEqual([]);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Download without them' }));
  expect(files.map(file => file.name)).toEqual(['Box.step']);
  expect(products(await files[0]!.text)).not.toContain('Broken');
});

it('says why when there is nothing to export', async () => {
  const document = { ...createPlateDocument({ name: 'Empty' }), parts: [] };
  const files = captureDownloads();
  render(<StudioExportButton design={() => document} />);
  await userEvent.click(screen.getByRole('button', { name: 'Export…' }));
  const dialog = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
  expect(within(dialog).getByRole('alert').textContent).toMatch(/no parts/i);
  expect(files).toEqual([]);
});

it('exports what the view shows after Roll to here, and says that what is past the bar is left out', async () => {
  const document = design();
  const [plate, shelf] = document.parts;
  // The bar just after the plate's Extrude: its copy and the shelf come later.
  const rolledTo = designSteps(document).find(step => step.kind === 'extrude' && step.partId === plate!.id)!.id;
  const files = captureDownloads();
  render(<StudioExportButton design={() => document} rolledTo={() => rolledTo} />);
  await userEvent.click(screen.getByRole('button', { name: 'Export…' }));
  const dialog = screen.getByRole('dialog', { name: 'Export parts' });
  expect(within(dialog).getByText(/rollback bar/)).toBeTruthy();
  await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
  expect(files.map(file => file.name)).toEqual(['Box.step']);
  expect(products(await files[0]!.text)).toEqual([plate!.name]);
  cleanup();

  // A rolled-back part's own row refuses, rather than writing what the view leaves out.
  render(
    <PartsList
      rows={[{ key: shelf!.id, part: shelf!, name: shelf!.name }]}
      document={document}
      rolledTo={rolledTo}
      hidden={false}
      studio
      selectedKey={undefined}
      hiddenParts={new Set()}
      onToggleHidden={() => undefined}
      trouble={() => null}
      onPick={() => undefined}
      onRename={() => undefined}
    />
  );
  fireEvent.contextMenu(screen.getByRole('button', { name: /^Shelf/ }), { clientX: 10, clientY: 10 });
  await userEvent.click(screen.getByRole('menuitem', { name: 'Export…' }));
  const row = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.click(within(row).getByRole('button', { name: 'Download' }));
  expect(within(row).getByRole('alert').textContent).toMatch(/past the rollback bar/);
  expect(files).toHaveLength(1);
});

it('blames the bar only for what it leaves out', async () => {
  const plateDocument = createPlateDocument({ name: 'Box', width: 120, height: 80, thickness: 18 });
  // A part that can't be built, before the plate: a loose point is no outline, but more than a new design's blank sketch.
  const broken = {
    ...createCadPart('Broken', 12),
    sketch: { id: 'broken-sketch', entities: [{ id: 'loose', type: 'point' as const, x: 5, y: 5 }], constraints: [] },
  };
  const document = { ...plateDocument, parts: [broken, ...plateDocument.parts] };
  const steps = designSteps(document);
  const step = (kind: string, partId: string) => steps.find(candidate => candidate.kind === kind && candidate.partId === partId)!.id;
  const files = captureDownloads();
  const exportRow = async (rolledTo: string) => {
    render(
      <PartsList
        rows={[{ key: broken.id, part: broken, name: broken.name }]}
        document={document}
        rolledTo={rolledTo}
        hidden={false}
        studio
        selectedKey={undefined}
        hiddenParts={new Set()}
        onToggleHidden={() => undefined}
        trouble={() => null}
        onPick={() => undefined}
        onRename={() => undefined}
      />
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Broken/ }), { clientX: 10, clientY: 10 });
    await userEvent.click(screen.getByRole('menuitem', { name: 'Export…' }));
    const dialog = screen.getByRole('dialog', { name: 'Export parts' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
    const text = within(dialog).getByRole('alert').textContent;
    cleanup();
    return text;
  };
  // Before the bar, a broken part says what's wrong with it, not that the bar left it out.
  expect(await exportRow(step('extrude', broken.id))).toMatch(/^Broken: Its sketch needs fixing first/);
  // A bar at the last step is no rollback at all.
  expect(await exportRow(steps.at(-1)!.id)).toMatch(/^Broken: /);

  // Rolled back to before any Extrude, the whole design's export says the bar is why there is nothing.
  render(<StudioExportButton design={() => document} rolledTo={() => step('sketch', broken.id)} />);
  await userEvent.click(screen.getByRole('button', { name: 'Export…' }));
  const dialog = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
  expect(within(dialog).getByRole('alert').textContent).toMatch(/before the rollback bar/);
  expect(files).toEqual([]);
  cleanup();

  // At its last step, the bar isn't mentioned.
  render(<StudioExportButton design={() => document} rolledTo={() => steps.at(-1)!.id} />);
  await userEvent.click(screen.getByRole('button', { name: 'Export…' }));
  expect(within(screen.getByRole('dialog', { name: 'Export parts' })).queryByText(/rollback bar/)).toBeNull();
});

it('says a new design has no parts to export, not that its placeholder sketch needs fixing', async () => {
  const document = { ...createCadDocument('New'), parts: [createCadPart()] };
  const files = captureDownloads();
  render(<StudioExportButton design={() => document} />);
  await userEvent.click(screen.getByRole('button', { name: 'Export…' }));
  const dialog = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
  expect(within(dialog).getByRole('alert').textContent).toBe('There are no parts to export.');
  expect(files).toEqual([]);
});

it('exports binary STL for one part, one copy, and every shown studio part in inches', async () => {
  const document = design();
  const files = captureDownloads();
  const [plate] = document.parts;
  const copyId = plate!.copies![0]!.id;
  render(
    <PartsList
      rows={[
        { key: plate!.id, part: plate!, name: plate!.name },
        { key: `${plate!.id}/${copyId}`, part: plate!, name: 'Plate copy' },
      ]}
      document={document}
      hidden={false}
      studio
      selectedKey={undefined}
      hiddenParts={new Set()}
      onToggleHidden={() => undefined}
      trouble={() => null}
      onPick={() => undefined}
      onRename={() => undefined}
    />
  );

  fireEvent.contextMenu(screen.getByRole('button', { name: new RegExp(`^${plate!.name}(?! copy)`) }), { clientX: 10, clientY: 10 });
  await userEvent.click(screen.getByRole('menuitem', { name: 'Export…' }));
  const partDialog = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.selectOptions(within(partDialog).getByRole('combobox', { name: 'Format' }), 'stl');
  await userEvent.click(within(partDialog).getByRole('button', { name: 'Download' }));
  expect(files.map(file => file.name)).toEqual([`${plate!.name}.stl`]);
  const partBytes = await files[0]!.bytes;
  expect(new TextDecoder().decode(partBytes.subarray(0, 80)).startsWith('solid ')).toBe(false);
  expect(loadStl(partBytes)).toHaveLength(1);

  fireEvent.contextMenu(screen.getByRole('button', { name: /^Plate copy/ }), { clientX: 10, clientY: 10 });
  await userEvent.click(screen.getByRole('menuitem', { name: 'Export…' }));
  const copyDialog = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.selectOptions(within(copyDialog).getByRole('combobox', { name: 'Format' }), 'stl');
  await userEvent.click(within(copyDialog).getByRole('button', { name: 'Download' }));
  expect(files[1]!.name).toBe('Plate copy.stl');
  const copyBodies = loadStl(await files[1]!.bytes);
  expect(copyBodies).toHaveLength(1);
  // Copy sits 300 mm along x.
  const xs = Array.from(copyBodies[0]!.mesh.positions).filter((_, idx) => idx % 3 === 0);
  expect(Math.min(...xs)).toBeCloseTo(300, 2);
  cleanup();

  // Whole studio STL with hidden shelf excluded, scaled to inches.
  const shelf = document.parts[1]!;
  saveShownState(document.id, { hiddenParts: [shelf.id], featureVisibility: {} });
  render(<StudioExportButton design={() => document} />);
  await userEvent.click(screen.getByRole('button', { name: 'Export…' }));
  const studioDialog = screen.getByRole('dialog', { name: 'Export parts' });
  const options = Array.from(within(studioDialog).getByRole<HTMLSelectElement>('combobox', { name: 'Format' }).options).map(o => o.value);
  expect(options).toEqual(['step', 'stl']);
  await userEvent.selectOptions(within(studioDialog).getByRole('combobox', { name: 'Format' }), 'stl');
  await userEvent.selectOptions(within(studioDialog).getByRole('combobox', { name: 'Units' }), 'in');
  await userEvent.click(within(studioDialog).getByRole('button', { name: 'Download' }));
  expect(files[2]!.name).toBe('Box.stl');
  const studioBodies = loadStl(await files[2]!.bytes);
  expect(studioBodies).toHaveLength(2);
  const studioXs = studioBodies.flatMap(b => Array.from(b.mesh.positions).filter((_, idx) => idx % 3 === 0));
  expect(Math.max(...studioXs) - Math.min(...studioXs)).toBeCloseTo(420 / 25.4, 2);
});

it('exports single-part 2D DXF/SVG with Include pockets, hides splines checkbox, and resets format back to sketch', async () => {
  const base = createPlateDocument({ name: 'Box', width: 120, height: 80, thickness: 18 });
  const plate = base.parts[0]!;
  plate.sketch = addCircle(plate.sketch, { x: 25, y: 25, radius: 5 });
  const pocket = {
    ...createCadPart('Pocket', 18),
    id: 'pocket',
    drawnOn: { on: { partId: plate.id, face: 'top' as const }, offset: 0 },
    remove: { depth: 6 },
  };
  pocket.sketch = addCircle(pocket.sketch, { x: 75, y: 40, radius: 10 });
  const document: CadDocument = { ...base, parts: [plate, pocket] };
  const files = captureDownloads();

  render(
    <PartsList
      rows={[{ key: plate.id, part: plate, name: plate.name }]}
      document={document}
      hidden={false}
      studio
      selectedKey={undefined}
      hiddenParts={new Set()}
      onToggleHidden={() => undefined}
      trouble={() => null}
      onPick={() => undefined}
      onRename={() => undefined}
    />
  );

  fireEvent.contextMenu(screen.getByRole('button', { name: new RegExp(`^${plate.name}`) }), { clientX: 10, clientY: 10 });
  await userEvent.click(screen.getByRole('menuitem', { name: 'Export…' }));
  const dialog = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Format' }), 'dxf');
  expect(within(dialog).queryByRole('checkbox', { name: 'Export splines as polylines' })).toBeNull();
  const pocketsBox = within(dialog).getByRole<HTMLInputElement>('checkbox', { name: 'Include pockets' });
  expect(pocketsBox.checked).toBe(true);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
  expect(files[0]!.name).toBe(`${plate.name}.dxf`);
  const dxfWithPockets = await files[0]!.text;
  expect(dxfWithPockets).toContain('POCKETS');

  fireEvent.contextMenu(screen.getByRole('button', { name: new RegExp(`^${plate.name}`) }), { clientX: 10, clientY: 10 });
  await userEvent.click(screen.getByRole('menuitem', { name: 'Export…' }));
  const svgDialog = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.selectOptions(within(svgDialog).getByRole('combobox', { name: 'Format' }), 'svg');
  await userEvent.click(within(svgDialog).getByRole('checkbox', { name: 'Include pockets' }));
  await userEvent.click(within(svgDialog).getByRole('button', { name: 'Download' }));
  expect(files[1]!.name).toBe(`${plate.name}.svg`);
  const svgNoPockets = await files[1]!.text;
  expect(svgNoPockets).toContain('<g id="outline"');
  expect(svgNoPockets).toContain('<g id="holes"');
  expect(svgNoPockets).not.toContain('<g id="pockets"');
  cleanup();

  // Switching ExportDialog target from parts back to sketch resets format from 'step'/'stl' to 'dxf'.
  const { rerender } = render(<ExportDialog target={{ kind: 'parts', name: 'Box', document }} unit="mm" onClose={() => undefined} />);
  const partsDialog = screen.getByRole('dialog', { name: 'Export parts' });
  await userEvent.selectOptions(within(partsDialog).getByRole('combobox', { name: 'Format' }), 'stl');
  expect(within(partsDialog).getByRole<HTMLSelectElement>('combobox', { name: 'Format' }).value).toBe('stl');
  rerender(<ExportDialog target={{ kind: 'sketch', name: 'Sketch 1', sketch: plate.sketch }} unit="mm" onClose={() => undefined} />);
  const sketchDialog = screen.getByRole('dialog', { name: 'Export sketch' });
  expect(within(sketchDialog).getByRole<HTMLSelectElement>('combobox', { name: 'Format' }).value).toBe('dxf');
});
