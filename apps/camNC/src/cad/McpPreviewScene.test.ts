import { userEvent } from '@vitest/browser/context';
import { parseCadDocument } from '@wbcnc/cad';
import { buildAssemblyPreview, deserializeAssemblyPreview } from '@wbcnc/cad-mesh';
import { afterEach, expect, it } from 'vitest';
import cupboardJson from '../../../../packages/cad-script/fixtures/designs/cupboard.json?raw';
import { PreviewScene, type SelectedPartInfo } from '../../../../packages/cad-script/mcp-app/scene';

let container: HTMLDivElement | null = null;
let scene: PreviewScene | null = null;

afterEach(() => {
  scene?.dispose();
  scene = null;
  container?.remove();
  container = null;
});

function nextFrame(): Promise<void> {
  return new Promise(resolve => requestAnimationFrame(() => resolve()));
}

it('renders a rotatable 3D cupboard preview, switches view/display modes, and picks parts', async () => {
  container = document.createElement('div');
  container.style.width = '480px';
  container.style.height = '360px';
  document.body.appendChild(container);
  const canvas = document.createElement('canvas');
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  container.appendChild(canvas);

  const selected: (SelectedPartInfo | null)[] = [];
  scene = new PreviewScene(canvas, container, part => selected.push(part));

  const documentModel = parseCadDocument(JSON.parse(cupboardJson));
  const payload = buildAssemblyPreview(documentModel, 'cupboard');
  const decoded = deserializeAssemblyPreview(payload);
  expect(decoded.meshes.length).toBeGreaterThan(1);

  scene.load(decoded);
  await nextFrame();
  await nextFrame();

  expect(canvas.width).toBeGreaterThan(0);
  expect(canvas.height).toBeGreaterThan(0);

  // Exercise camera presets, layout views, explosion slider, and display styles.
  scene.setCameraPreset('top');
  scene.setCameraPreset('front');
  scene.setCameraPreset('right');
  scene.setCameraPreset('iso');
  scene.setViewMode('exploded');
  scene.setExplosionProgress(0.5);
  scene.setViewMode('flat');
  scene.setDisplayMode('translucent');
  scene.setDisplayMode('shaded');
  scene.setDisplayMode('edges');
  scene.setViewMode('assembled');
  await nextFrame();

  // Clicking the center of the framed cupboard should pick a part, and clearSelection resets it.
  await userEvent.click(canvas);
  expect(selected.at(-1)).not.toBeNull();
  expect(selected.at(-1)!.thickness).toBeGreaterThan(0);

  scene.clearSelection();
  expect(selected.at(-1)).toBeNull();

  // Clearing the scene removes meshes so a subsequent click picks nothing.
  scene.clear();
  await nextFrame();
  await userEvent.click(canvas);
  expect(selected.at(-1)).toBeNull();
});
