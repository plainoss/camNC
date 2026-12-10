import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables, type McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { deserializeAssemblyPreview, type SerializedAssemblyPreview } from '@wbcnc/cad-mesh/previewCodec';
import { PreviewScene, type PreviewCameraPreset, type PreviewDisplayMode, type PreviewViewMode, type SelectedPartInfo } from './scene';

interface ToolSummaryPayload {
  name?: string;
  ok?: boolean;
  partCount?: number;
  warningsCount?: number;
  errors?: string[];
  available?: string[];
}

interface PreviewToolResult {
  preview?: SerializedAssemblyPreview;
  available?: string[];
  error?: string;
}

const shell = document.querySelector<HTMLElement>('.preview-shell')!;
const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const viewport = document.getElementById('viewport') as HTMLElement;
const designNameEl = document.getElementById('design-name') as HTMLElement;
const designMetaEl = document.getElementById('design-meta') as HTMLElement;
const designSelect = document.getElementById('design-select') as HTMLSelectElement;
const explodeWrap = document.getElementById('explode-wrap') as HTMLElement;
const explodeSlider = document.getElementById('explode-slider') as HTMLInputElement;
const displaySelect = document.getElementById('display-select') as HTMLSelectElement;
const selectionPill = document.getElementById('selection-pill') as HTMLElement;
const selectionLabel = document.getElementById('selection-label') as HTMLElement;
const mentionBtn = document.getElementById('mention-btn') as HTMLButtonElement;
const clearSelectionBtn = document.getElementById('clear-selection-btn') as HTMLButtonElement;
const overlayTitle = document.getElementById('overlay-title') as HTMLElement;
const overlayList = document.getElementById('overlay-list') as HTMLUListElement;
const statusLine = document.getElementById('status-line') as HTMLElement;
const clashBadge = document.getElementById('clash-badge') as HTMLElement;

let selectedPart: SelectedPartInfo | null = null;
let currentDesignName = '';
let loadSeq = 0;
let receivedToolNotification = false;
let sceneInitError: string | null = null;
let standaloneTimer: ReturnType<typeof setTimeout> | null = null;

function formatMm(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value * 10) / 10) : '?';
}

function setState(state: 'loading' | 'ready' | 'error', title = '', items: string[] = []): void {
  shell.dataset.state = state;
  overlayTitle.textContent = title;
  overlayList.innerHTML = '';
  overlayList.hidden = items.length === 0;
  for (const item of items) {
    const li = document.createElement('li');
    li.textContent = item;
    overlayList.appendChild(li);
  }
}

function clearDisplayedPreview(): void {
  scene?.clear();
  designMetaEl.textContent = '';
  clashBadge.hidden = true;
}

function updateSelectionUi(part: SelectedPartInfo | null, canUpdateContext: boolean): void {
  selectedPart = part;
  if (!part) {
    selectionPill.hidden = true;
    return;
  }
  const [w, h] = part.size;
  selectionLabel.textContent = `${part.name} · ${formatMm(w)} × ${formatMm(h)} × ${formatMm(part.thickness)} mm`;
  mentionBtn.hidden = !canUpdateContext;
  selectionPill.hidden = false;
}

function updateAvailableDesigns(available: string[] | undefined, active: string): void {
  if (!available || available.length <= 1) {
    designSelect.hidden = true;
    designNameEl.hidden = false;
    designNameEl.textContent = active || 'Design preview';
    return;
  }
  designSelect.innerHTML = '';
  for (const name of available) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    option.selected = name === active;
    designSelect.appendChild(option);
  }
  designSelect.hidden = false;
  designNameEl.hidden = true;
}

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

let scene: PreviewScene | null = null;
const app = new App({ name: 'camNC 3D Preview', version: '0.1.0' }, {});

function canUpdateModelContext(): boolean {
  const capability = app.getHostCapabilities()?.updateModelContext;
  return Boolean(capability && (!('text' in capability) || capability.text !== undefined));
}

try {
  scene = new PreviewScene(canvas, viewport, part => updateSelectionUi(part, canUpdateModelContext()));
} catch (cause) {
  sceneInitError = cause instanceof Error ? cause.message : 'WebGL is unavailable in this environment.';
  setState('error', '3D preview unavailable', [sceneInitError]);
}

async function fetchAndRender(name?: string): Promise<void> {
  if (!scene) {
    setState('error', '3D preview unavailable', [sceneInitError ?? 'WebGL is unavailable in this environment.']);
    return;
  }
  const seq = ++loadSeq;
  setState('loading', name ? `Building 3D preview for ${name}…` : 'Loading latest design…');
  try {
    const response = await app.callServerTool({
      name: 'read_design_preview',
      arguments: name ? { name } : {},
    });
    if (seq !== loadSeq) return;
    const payload = (response.structuredContent ?? {}) as PreviewToolResult;
    if (response.isError || !payload.preview) {
      const fallbackText =
        payload.error ??
        response.content?.find((block): block is { type: 'text'; text: string } => block.type === 'text')?.text ??
        'Could not load 3D preview.';
      clearDisplayedPreview();
      updateAvailableDesigns(payload.available, name ?? '');
      setState('error', name ? `Could not preview ${name}` : 'No checked design to preview', [fallbackText]);
      return;
    }
    const decoded = deserializeAssemblyPreview(payload.preview);
    currentDesignName = decoded.name;
    updateAvailableDesigns(payload.available, decoded.name);
    const partLabel = `${decoded.meshes.length} ${decoded.meshes.length === 1 ? 'body' : 'bodies'}`;
    designMetaEl.textContent = `${partLabel} · ${decoded.units}`;
    if (decoded.clashes.length > 0) {
      clashBadge.hidden = false;
      clashBadge.textContent = `${decoded.clashes.length} ${decoded.clashes.length === 1 ? 'collision' : 'collisions'}`;
    } else {
      clashBadge.hidden = true;
    }
    scene.load(decoded);
    if (decoded.meshes.length === 0) {
      const reasons = decoded.problems.map(problem => `${problem.name}: ${problem.message}`);
      setState('error', `${decoded.name} has no 3D bodies yet`, reasons);
      return;
    }
    setState('ready');
    statusLine.textContent = 'Drag to rotate · Right-drag to pan · Scroll to zoom · Click a part to inspect';
  } catch (cause) {
    if (seq !== loadSeq) return;
    clearDisplayedPreview();
    const message = cause instanceof Error ? cause.message : 'Failed to load 3D preview.';
    setState('error', 'Could not load 3D preview', [message]);
  }
}

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-view]')) {
  button.addEventListener('click', () => {
    const mode = button.dataset.view as PreviewViewMode;
    for (const sibling of document.querySelectorAll<HTMLButtonElement>('[data-view]')) {
      sibling.setAttribute('aria-checked', String(sibling === button));
    }
    explodeWrap.hidden = mode !== 'exploded';
    scene?.setViewMode(mode);
  });
}

explodeSlider.addEventListener('input', () => {
  scene?.setExplosionProgress(Number(explodeSlider.value) / 100);
});

displaySelect.addEventListener('change', () => {
  scene?.setDisplayMode(displaySelect.value as PreviewDisplayMode);
});

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-camera]')) {
  button.addEventListener('click', () => {
    scene?.setCameraPreset(button.dataset.camera as PreviewCameraPreset);
  });
}

designSelect.addEventListener('change', () => {
  if (designSelect.value) void fetchAndRender(designSelect.value);
});

clearSelectionBtn.addEventListener('click', () => {
  scene?.clearSelection();
});

mentionBtn.addEventListener('click', async () => {
  const part = selectedPart;
  if (!part || !canUpdateModelContext()) return;
  const designName = currentDesignName || 'design';
  const [w, h] = part.size;
  const label = `${part.name} (${formatMm(w)} × ${formatMm(h)} × ${formatMm(part.thickness)} mm)`;
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: `Selected part in ${designName} 3D preview: ${label} (partId=${part.partId}${part.copyId ? `, copyId=${part.copyId}` : ''}).`,
        },
      ],
    });
    statusLine.textContent = `Attached ${part.name} to your next message.`;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : 'Could not attach selection to chat.';
    statusLine.textContent = message;
  }
});

// Register all MCP Apps handlers before connecting so no initial notifications are missed.
app.ontoolinput = ({ arguments: args }) => {
  receivedToolNotification = true;
  ++loadSeq;
  const name = typeof args?.name === 'string' ? args.name : undefined;
  if (name) {
    currentDesignName = name;
    designNameEl.textContent = name;
  }
  if (!scene) return;
  setState('loading', name ? `Checking ${name}…` : 'Checking design…');
};

app.ontoolresult = result => {
  receivedToolNotification = true;
  const structured = (result.structuredContent ?? {}) as ToolSummaryPayload;
  if (structured.name) {
    currentDesignName = structured.name;
    designNameEl.textContent = structured.name;
  }
  if (result.isError || structured.ok === false) {
    ++loadSeq;
    clearDisplayedPreview();
    const errors = structured.errors?.length
      ? structured.errors
      : [
          result.content?.find((block): block is { type: 'text'; text: string } => block.type === 'text')?.text ??
            'The design check did not pass.',
        ];
    updateAvailableDesigns(structured.available, structured.name ?? currentDesignName);
    setState('error', structured.name ? `${structured.name} needs repair` : 'Design check failed', errors);
    return;
  }
  void fetchAndRender(structured.name ?? (currentDesignName || undefined));
};

app.ontoolcancelled = () => {
  receivedToolNotification = true;
  ++loadSeq;
  clearDisplayedPreview();
  if (!scene) return;
  setState('error', 'Preview cancelled');
};

app.onhostcontextchanged = ctx => {
  applyHostContext(ctx);
};

app.onteardown = async () => {
  ++loadSeq;
  if (standaloneTimer !== null) {
    clearTimeout(standaloneTimer);
    standaloneTimer = null;
  }
  scene?.dispose();
  scene = null;
  return {};
};

app
  .connect()
  .then(() => {
    applyHostContext(app.getHostContext());
    // When a host opens or reloads the pane standalone without replaying a tool result, load the latest saved design.
    standaloneTimer = setTimeout(() => {
      standaloneTimer = null;
      if (!receivedToolNotification && scene && app.getHostCapabilities()?.serverTools) {
        void fetchAndRender();
      }
    }, 250);
  })
  .catch(cause => {
    const message = cause instanceof Error ? cause.message : 'Failed to connect to host.';
    setState('error', 'Host connection failed', [message]);
  });
