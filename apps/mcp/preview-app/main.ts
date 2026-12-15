import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables, type McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { deserializeAssemblyPreview, type DecodedAssemblyPreview, type SerializedAssemblyPreview } from '@wbcnc/cad-mesh/previewCodec';
import {
  PreviewScene,
  type PreviewCameraPreset,
  type PreviewDisplayMode,
  type PreviewViewMode,
  type SelectedPartInfo,
} from '@wbcnc/cad-mesh/previewScene';

interface PartSummary {
  name?: string;
  thickness?: number;
  outline?: [number, number];
  cuts?: number;
  holes?: number;
}

interface PreviewWarning {
  code?: string;
  message?: string;
}

interface PreviewStudioSummary {
  id: string;
  name: string;
  partCount: number;
  overallSize?: [number, number, number];
  scriptError?: string;
}

function hasValidOverallSize(size: unknown): size is [number, number, number] {
  return Array.isArray(size) && size.length === 3 && size.every(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

interface CachedStudioPreview {
  preview: SerializedAssemblyPreview;
  parts?: PartSummary[];
  overallSize?: [number, number, number];
}

interface RemotePreviewPayload {
  ok?: boolean;
  draftId?: string;
  sessionId?: string;
  mode?: 'new' | 'proposal';
  revisionSeq?: number;
  title?: string;
  summary?: string;
  openUrl?: string;
  overallSize?: [number, number, number];
  parts?: PartSummary[];
  studios?: PreviewStudioSummary[];
  activeStudioId?: string;
  warnings?: Array<string | PreviewWarning>;
  cutterFitNotes?: string[];
  preview?: SerializedAssemblyPreview;
  previewDeferred?: boolean;
  error?: string;
  scriptError?: string;
  next?: string;
}

const titleEl = document.getElementById('design-title') as HTMLElement;
const badgesEl = document.getElementById('design-badges') as HTMLElement;
const openLinkEl = document.getElementById('open-link') as HTMLAnchorElement;
const studioTabsEl = document.getElementById('studio-tabs') as HTMLElement;
const viewportSection = document.getElementById('viewport-section') as HTMLElement;
const viewportOverlay = document.getElementById('viewport-overlay') as HTMLElement;
const viewportHint = document.getElementById('viewport-hint') as HTMLElement;
const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const explodeWrap = document.getElementById('explode-wrap') as HTMLElement;
const explodeSlider = document.getElementById('explode-slider') as HTMLInputElement;
const displaySelect = document.getElementById('display-select') as HTMLSelectElement;
const selectionPill = document.getElementById('selection-pill') as HTMLElement;
const selectionLabel = document.getElementById('selection-label') as HTMLElement;
const mentionBtn = document.getElementById('mention-btn') as HTMLButtonElement;
const clearSelectionBtn = document.getElementById('clear-selection-btn') as HTMLButtonElement;
const detailsBody = document.getElementById('details-body') as HTMLElement;

const kDefaultViewportHint = 'Drag to orbit · Scroll to zoom · Right-drag to pan · Click a part to inspect';

let scene: PreviewScene | null = null;
let sceneInitError: string | null = null;
let selectedPart: SelectedPartInfo | null = null;
let currentTitle = 'camNC Design';
let currentPayload: RemotePreviewPayload | null = null;
let currentScopeKey = '';
let activeStudioId: string | null = null;
const studioCache = new Map<string, CachedStudioPreview>();
let loadSeq = 0;
let receivedToolEvent = false;
let standaloneTimer: number | undefined;

function cancelStandaloneFallback(): void {
  if (standaloneTimer !== undefined) {
    window.clearTimeout(standaloneTimer);
    standaloneTimer = undefined;
  }
}

function resetViewportHint(): void {
  viewportHint.textContent = kDefaultViewportHint;
}

function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
  } catch {
    // Reject invalid or non-HTTP(S) URLs.
  }
  return null;
}

function el(tag: string, className?: string, text?: string | number | null): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatMm(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value * 10) / 10) : '?';
}

function setViewportState(state: 'loading' | 'ready' | 'unavailable', message = ''): void {
  viewportSection.dataset.state = state;
  viewportOverlay.textContent = message;
  viewportHint.hidden = state !== 'ready';
}

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

const app = new App({ name: 'camnc-preview', version: '2.0.0' }, {});

function canUpdateModelContext(): boolean {
  const capability = app.getHostCapabilities()?.updateModelContext;
  return Boolean(capability && (!('text' in capability) || capability.text !== undefined));
}

function updateSelectionUi(part: SelectedPartInfo | null): void {
  selectedPart = part;
  if (!part) {
    selectionPill.hidden = true;
    return;
  }
  const [w, h] = part.size;
  selectionLabel.textContent = `${part.name} · ${formatMm(w)} × ${formatMm(h)} × ${formatMm(part.thickness)} mm`;
  mentionBtn.hidden = !canUpdateModelContext();
  selectionPill.hidden = false;
}

try {
  scene = new PreviewScene(canvas, viewportSection, part => updateSelectionUi(part));
  canvas.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    setViewportState('unavailable', 'WebGL context was lost. Re-open the preview to restore 3D rendering.');
  });
} catch (cause) {
  sceneInitError = cause instanceof Error ? cause.message : 'WebGL is unavailable in this browser.';
  setViewportState('unavailable', `3D preview unavailable: ${sceneInitError}`);
}

function renderMetadata(data: RemotePreviewPayload, clashCount = 0): void {
  currentTitle = data.title || 'camNC Design Draft';
  titleEl.textContent = currentTitle;

  const badgeNodes: HTMLElement[] = [];
  if (data.mode) {
    badgeNodes.push(el('span', 'badge', data.mode === 'proposal' ? 'Proposal' : 'New design'));
  }
  if (typeof data.revisionSeq === 'number') {
    badgeNodes.push(el('span', 'badge', `Rev #${data.revisionSeq}`));
  }
  if (clashCount > 0) {
    badgeNodes.push(el('span', 'clash-badge', `${clashCount} ${clashCount === 1 ? 'collision' : 'collisions'}`));
  }
  badgesEl.replaceChildren(...badgeNodes);

  const openUrl = safeHttpUrl(data.openUrl);
  if (openUrl) {
    openLinkEl.href = openUrl;
    openLinkEl.hidden = false;
  } else {
    openLinkEl.removeAttribute('href');
    openLinkEl.hidden = true;
  }

  const children: HTMLElement[] = [];
  if (data.summary) {
    children.push(el('p', 'summary', data.summary));
  }

  const metrics = el('div', 'metrics');
  if (hasValidOverallSize(data.overallSize)) {
    const box = el('div');
    box.appendChild(el('span', 'metric-label', 'Overall dimensions (W × D × H)'));
    box.appendChild(el('strong', undefined, `${data.overallSize.join(' × ')} mm`));
    metrics.appendChild(box);
  }
  if (Array.isArray(data.parts)) {
    const countBox = el('div');
    countBox.appendChild(el('span', 'metric-label', 'Parts'));
    countBox.appendChild(el('strong', undefined, String(data.parts.length)));
    metrics.appendChild(countBox);
  }
  if (metrics.childElementCount > 0) children.push(metrics);

  if (Array.isArray(data.parts) && data.parts.length > 0) {
    const details = el('details', 'collapsible');
    details.appendChild(el('summary', undefined, `Parts (${data.parts.length})`));
    const table = el('table', 'parts');
    const thead = el('thead');
    const headRow = el('tr');
    for (const label of ['Part', 'Thickness', 'Outline', 'Cuts / Holes']) {
      headRow.appendChild(el('th', undefined, label));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = el('tbody');
    for (const part of data.parts) {
      const tr = el('tr');
      tr.appendChild(el('td', undefined, part.name || 'Part'));
      tr.appendChild(el('td', undefined, part.thickness !== undefined ? `${part.thickness} mm` : '—'));
      const outline = Array.isArray(part.outline) ? `${part.outline.join(' × ')} mm` : '—';
      tr.appendChild(el('td', undefined, outline));
      const cuts = typeof part.cuts === 'number' ? part.cuts : 0;
      const holes = typeof part.holes === 'number' ? part.holes : 0;
      tr.appendChild(el('td', undefined, `${cuts} cuts, ${holes} holes`));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    details.appendChild(table);
    children.push(details);
  }

  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  const notes = Array.isArray(data.cutterFitNotes) ? data.cutterFitNotes : [];
  if (warnings.length > 0 || notes.length > 0) {
    const details = el('details', 'collapsible');
    details.setAttribute('open', '');
    details.appendChild(el('summary', undefined, `Warnings & Fit Notes (${warnings.length + notes.length})`));
    const list = el('ul', 'warnings');
    for (const warning of warnings) {
      const msg = typeof warning === 'string' ? warning : warning?.message || '';
      const code = typeof warning === 'object' && warning?.code ? `[${warning.code}] ` : '';
      if (msg) list.appendChild(el('li', 'warning-item', `${code}${msg}`));
    }
    for (const note of notes) {
      if (typeof note === 'string' && note) list.appendChild(el('li', 'warning-item', note));
    }
    details.appendChild(list);
    children.push(details);
  }

  detailsBody.replaceChildren(...children);
}

function updateTabSelectionUi(): void {
  for (const button of studioTabsEl.querySelectorAll<HTMLButtonElement>('[role="tab"]')) {
    const selected = button.dataset.studioId === activeStudioId;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
}

function selectStudio(studioId: string): void {
  if (!currentPayload || studioId === activeStudioId) return;
  const seq = ++loadSeq;
  activeStudioId = studioId;
  updateTabSelectionUi();
  const cached = studioCache.get(studioId);
  const studioMeta = currentPayload.studios?.find(item => item.id === studioId);
  if (cached) {
    renderMeshes(
      {
        ...currentPayload,
        activeStudioId: studioId,
        parts: cached.parts,
        overallSize: cached.overallSize ?? studioMeta?.overallSize,
      },
      cached.preview
    );
    return;
  }
  void fetchDeferredPreview(currentPayload, seq, studioId);
}

function renderStudioTabs(data: RemotePreviewPayload): void {
  const studios = Array.isArray(data.studios) ? data.studios : [];
  if (studios.length <= 1) {
    studioTabsEl.hidden = true;
    studioTabsEl.replaceChildren();
    return;
  }
  const currentId = activeStudioId && studios.some(item => item.id === activeStudioId) ? activeStudioId : studios[0]!.id;
  activeStudioId = currentId;

  const buttons = studios.map((studio, index) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'studio-tab';
    btn.setAttribute('role', 'tab');
    btn.dataset.studioId = studio.id;
    const isSelected = studio.id === currentId;
    btn.setAttribute('aria-selected', String(isSelected));
    btn.tabIndex = isSelected ? 0 : -1;
    btn.appendChild(el('span', undefined, studio.name));
    btn.appendChild(el('span', 'studio-tab-count', studio.partCount));
    btn.addEventListener('click', () => selectStudio(studio.id));
    btn.addEventListener('keydown', event => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const nextIndex = (index + (event.key === 'ArrowRight' ? 1 : studios.length - 1)) % studios.length;
      const nextStudio = studios[nextIndex]!;
      const nextButton = studioTabsEl.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex];
      nextButton?.focus();
      selectStudio(nextStudio.id);
    });
    return btn;
  });

  studioTabsEl.replaceChildren(...buttons);
  studioTabsEl.hidden = false;
}

function overallSizeFromDecoded(decoded: DecodedAssemblyPreview): [number, number, number] | undefined {
  const mins = [Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity];
  for (const mesh of decoded.meshes) {
    for (let i = 0; i + 2 < mesh.positions.length; i += 3) {
      for (let axis = 0; axis < 3; axis++) {
        const v = mesh.positions[i + axis]!;
        if (v < mins[axis]!) mins[axis] = v;
        if (v > maxs[axis]!) maxs[axis] = v;
      }
    }
  }
  if (!mins.every(Number.isFinite) || !maxs.every(Number.isFinite)) return undefined;
  return [0, 1, 2].map(axis => Math.round((maxs[axis]! - mins[axis]!) * 100) / 100) as [number, number, number];
}

function renderMeshes(data: RemotePreviewPayload, serialized: SerializedAssemblyPreview): void {
  if (!scene) {
    setViewportState('unavailable', `3D preview unavailable: ${sceneInitError ?? 'WebGL unavailable.'}`);
    return;
  }
  try {
    const decoded = deserializeAssemblyPreview(serialized);
    const hasSize = hasValidOverallSize(data.overallSize);
    const computedSize = hasSize ? undefined : overallSizeFromDecoded(decoded);
    const hasParts = Array.isArray(data.parts) && data.parts.length > 0;
    const enriched: RemotePreviewPayload = {
      ...data,
      ...(!hasSize && computedSize && { overallSize: computedSize }),
      ...(!hasParts && {
        parts: decoded.parts.map(part => ({
          name: part.name,
          thickness: Math.round(part.thickness * 10) / 10,
          outline: [Math.round(part.size[0] * 10) / 10, Math.round(part.size[1] * 10) / 10],
        })),
      }),
    };
    renderMetadata(enriched, decoded.clashes.length);
    if (data.activeStudioId) {
      studioCache.set(data.activeStudioId, {
        preview: serialized,
        ...(Array.isArray(enriched.parts) && { parts: enriched.parts }),
        ...(hasValidOverallSize(enriched.overallSize) && { overallSize: enriched.overallSize }),
      });
    }
    resetViewportHint();
    scene.load(decoded);
    if (decoded.meshes.length === 0) {
      const reason = decoded.problems[0]?.message ?? 'No 3D bodies could be meshed for this design.';
      setViewportState('unavailable', reason);
      return;
    }
    setViewportState('ready');
  } catch (cause) {
    scene.clear();
    const message = cause instanceof Error ? cause.message : 'Could not decode 3D geometry.';
    setViewportState('unavailable', message);
  }
}

async function fetchDeferredPreview(data: RemotePreviewPayload, seq: number, targetStudioId?: string): Promise<void> {
  if (!scene) return;
  if (!app.getHostCapabilities()?.serverTools) {
    setViewportState('unavailable', 'Interactive 3D mesh loading is not supported by this chat host.');
    return;
  }
  setViewportState('loading', 'Loading 3D geometry…');
  try {
    const args: Record<string, string> = {};
    if (data.draftId) args.draftId = data.draftId;
    else if (data.sessionId) args.sessionId = data.sessionId;
    if (targetStudioId) args.studioId = targetStudioId;
    const response = await app.callServerTool({ name: 'read_design_preview', arguments: args });
    if (seq !== loadSeq) return;
    const result = (response.structuredContent ?? {}) as RemotePreviewPayload;
    if (response.isError || !result.preview) {
      scene.clear();
      setViewportState('unavailable', result.error ?? 'Could not load 3D geometry.');
      return;
    }
    const merged: RemotePreviewPayload = {
      ...data,
      ...result,
      parts: result.parts,
      overallSize: result.overallSize,
      // Preserve project-level summary/studios unless result supplies fresher ones.
      ...(data.studios && !result.studios && { studios: data.studios }),
    };
    if (result.draftId) {
      const nextScopeKey = `${result.draftId}:${result.revisionSeq ?? ''}`;
      if (nextScopeKey !== currentScopeKey) {
        studioCache.clear();
        currentScopeKey = nextScopeKey;
      }
    }
    currentPayload = merged;
    if (result.activeStudioId) {
      activeStudioId = result.activeStudioId;
    }
    renderStudioTabs(merged);
    renderMeshes(merged, result.preview);
  } catch (cause) {
    if (seq !== loadSeq) return;
    scene.clear();
    const message = cause instanceof Error ? cause.message : 'Failed to load 3D geometry.';
    setViewportState('unavailable', message);
  }
}

function extractPlainText(result: { content?: Array<{ type: string; text?: string }> }): string | null {
  if (!Array.isArray(result.content)) return null;
  for (const block of result.content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      return block.text.trim();
    }
  }
  return null;
}

function extractPayload(result: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): RemotePreviewPayload | null {
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as RemotePreviewPayload;
  }
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block.type === 'text' && typeof block.text === 'string') {
        try {
          return JSON.parse(block.text) as RemotePreviewPayload;
        } catch {
          // Ignore non-JSON text blocks.
        }
      }
    }
  }
  return null;
}

openLinkEl.addEventListener('click', event => {
  const url = safeHttpUrl(openLinkEl.href);
  if (!url) {
    event.preventDefault();
    return;
  }
  if (app.getHostCapabilities()?.openLinks) {
    event.preventDefault();
    void app.openLink({ url }).catch(() => {
      window.open(url, '_blank', 'noopener,noreferrer');
    });
  }
});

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

clearSelectionBtn.addEventListener('click', () => {
  scene?.clearSelection();
  resetViewportHint();
});

mentionBtn.addEventListener('click', async () => {
  const part = selectedPart;
  if (!part || !canUpdateModelContext()) return;
  const title = currentTitle;
  const [w, h] = part.size;
  const label = `${part.name} (${formatMm(w)} × ${formatMm(h)} × ${formatMm(part.thickness)} mm)`;
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: `Selected part in ${title} 3D preview: ${label} (partId=${part.partId}${part.copyId ? `, copyId=${part.copyId}` : ''}).`,
        },
      ],
    });
    viewportHint.textContent = `Attached ${part.name} to your next message.`;
  } catch (cause) {
    viewportHint.textContent = cause instanceof Error ? cause.message : 'Could not attach selection.';
  }
});

app.ontoolinput = ({ arguments: args }) => {
  receivedToolEvent = true;
  cancelStandaloneFallback();
  ++loadSeq;
  const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
  if (title) titleEl.textContent = title;
  if (scene) setViewportState('loading', 'Preparing 3D preview…');
};

function formatDraftErrorMessage(payload: RemotePreviewPayload, result: { content?: Array<{ type: string; text?: string }> }): string {
  if (typeof payload.error === 'string' && payload.error.trim()) return payload.error.trim();
  if (typeof payload.scriptError === 'string' && payload.scriptError.trim()) return payload.scriptError.trim();
  const studioScriptError = payload.studios?.find(s => typeof s.scriptError === 'string' && s.scriptError.trim())?.scriptError;
  if (studioScriptError) return studioScriptError.trim();
  if (typeof payload.next === 'string' && payload.next.trim()) {
    const sanitized = payload.next
      .replace(/^Not a valid candidate yet\.\s*/i, '')
      .replace(/Do not reply with Proposal:[^.]*\.\s*/gi, '')
      .replace(/No draft or 3D preview was saved yet[^.]*\.\s*/gi, '')
      .replace(/Fix this in CAD-Script[^.]*\.\s*/gi, '')
      .replace(/To fix unreachable corners[\s\S]*?on joints\.\s*/gi, '')
      .replace(/STOP calling tools[^.]*\.\s*/gi, '')
      .replace(/Repeated stability failures[^.]*\.\s*/gi, '')
      .replace(/(?:^|\s)Next:\s*/i, ' ')
      .trim();
    if (sanitized && !/^Not a valid candidate yet/i.test(sanitized)) return sanitized;
  }
  const plain = extractPlainText(result);
  if (plain && !plain.startsWith('{')) return plain;
  return 'Design draft did not pass validation yet. Waiting for an updated revision.';
}

app.ontoolresult = result => {
  receivedToolEvent = true;
  cancelStandaloneFallback();
  const seq = ++loadSeq;
  const payload = extractPayload(result);
  if (!payload) {
    studioTabsEl.hidden = true;
    studioTabsEl.replaceChildren();
    if (scene) {
      scene.clear();
      const errorText = result.isError ? extractPlainText(result) : null;
      setViewportState('unavailable', errorText ?? 'Waiting for finalized camNC design data…');
    }
    return;
  }
  const nextScopeKey = payload.draftId ? `${payload.draftId}:${payload.revisionSeq ?? ''}` : '';
  if (!payload.draftId || nextScopeKey !== currentScopeKey) {
    studioCache.clear();
    currentScopeKey = nextScopeKey;
  }
  currentPayload = payload;
  if (result.isError || payload.ok === false) {
    if (!payload.draftId) {
      studioTabsEl.hidden = true;
      studioTabsEl.replaceChildren();
      renderMetadata({ ...payload, title: payload.title?.trim() || 'camNC Check Failed', openUrl: undefined });
    } else {
      activeStudioId = payload.activeStudioId ?? payload.studios?.[0]?.id ?? null;
      renderStudioTabs(payload);
      renderMetadata(payload);
    }
    scene?.clear();
    setViewportState('unavailable', formatDraftErrorMessage(payload, result));
    return;
  }
  activeStudioId = payload.activeStudioId ?? payload.studios?.[0]?.id ?? null;
  renderStudioTabs(payload);
  renderMetadata(payload);
  if (payload.preview) {
    renderMeshes({ ...payload, ...(activeStudioId && { activeStudioId }) }, payload.preview);
  } else if (payload.previewDeferred || payload.draftId || payload.sessionId) {
    void fetchDeferredPreview(payload, seq, activeStudioId ?? undefined);
  } else {
    scene?.clear();
    setViewportState('unavailable', '3D mesh preview was not included for this design.');
  }
};

app.ontoolcancelled = () => {
  receivedToolEvent = true;
  cancelStandaloneFallback();
  ++loadSeq;
  scene?.clear();
  if (scene) setViewportState('unavailable', 'Preview cancelled.');
};

app.onhostcontextchanged = ctx => {
  applyHostContext(ctx);
};

function disposeScene(): void {
  cancelStandaloneFallback();
  ++loadSeq;
  scene?.dispose();
  scene = null;
}

window.addEventListener('pagehide', disposeScene);

app.onteardown = async () => {
  disposeScene();
  return {};
};

app
  .connect()
  .then(() => {
    applyHostContext(app.getHostContext());
    // When opened or reloaded standalone (e.g. an aux_pane), fetch the user's latest finalized draft.
    if (!receivedToolEvent && scene && app.getHostCapabilities()?.serverTools) {
      const seq = ++loadSeq;
      standaloneTimer = window.setTimeout(() => {
        standaloneTimer = undefined;
        if (!receivedToolEvent && seq === loadSeq) {
          void fetchDeferredPreview({}, seq);
        }
      }, 250);
    }
  })
  .catch(cause => {
    const message = cause instanceof Error ? cause.message : 'Host connection failed.';
    setViewportState('unavailable', message);
  });
