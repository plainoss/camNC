export const MCP_PREVIEW_RESOURCE_URI = 'ui://camnc/preview';
export const MCP_PREVIEW_MIME_TYPE = 'text/html;profile=mcp-app';

/**
 * Self-contained MCP App HTML widget for `ui://camnc/preview`.
 * Uses `textContent` / DOM node construction exclusively and validates HTTP(S) URLs
 * before setting link targets to prevent XSS.
 */
export function renderPreviewWidgetHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>camNC Design Preview</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f8fafc;
    --card: #ffffff;
    --border: #e2e8f0;
    --text: #0f172a;
    --muted: #475569;
    --accent: #2563eb;
    --accent-text: #ffffff;
    --warn-bg: #fef3c7;
    --warn-text: #92400e;
    --warn-border: #fde68a;
    --badge-bg: #e0f2fe;
    --badge-text: #075985;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f172a;
      --card: #1e293b;
      --border: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #3b82f6;
      --accent-text: #ffffff;
      --warn-bg: #451a03;
      --warn-text: #fde68a;
      --warn-border: #92400e;
      --badge-bg: #0c4a6e;
      --badge-text: #bae6fd;
    }
  }
  body {
    margin: 0;
    padding: 16px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.45;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
    max-width: 680px;
    margin: 0 auto;
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    flex-wrap: wrap;
  }
  .title {
    margin: 0;
    font-size: 1.1rem;
    font-weight: 600;
  }
  .badges {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 0.75rem;
    font-weight: 500;
    background: var(--badge-bg);
    color: var(--badge-text);
  }
  .summary {
    margin: 10px 0 12px;
    color: var(--muted);
    font-size: 0.92rem;
  }
  .metrics {
    display: flex;
    gap: 16px;
    flex-wrap: wrap;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 8px;
    margin-bottom: 12px;
    font-size: 0.88rem;
  }
  .metric-label {
    color: var(--muted);
    font-size: 0.75rem;
    display: block;
  }
  .section-title {
    font-size: 0.8rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
    margin: 12px 0 6px;
  }
  .parts {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.86rem;
    margin-bottom: 12px;
  }
  .parts th, .parts td {
    text-align: left;
    padding: 6px 8px;
    border-bottom: 1px solid var(--border);
  }
  .parts th {
    color: var(--muted);
    font-weight: 500;
  }
  .warnings {
    list-style: none;
    padding: 0;
    margin: 0 0 14px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .warning-item {
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--warn-bg);
    color: var(--warn-text);
    border: 1px solid var(--warn-border);
    font-size: 0.84rem;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 12px;
  }
  .open-btn {
    display: inline-block;
    padding: 8px 14px;
    border-radius: 8px;
    background: var(--accent);
    color: var(--accent-text);
    text-decoration: none;
    font-weight: 600;
    font-size: 0.9rem;
  }
  .empty {
    color: var(--muted);
    font-size: 0.9rem;
  }
</style>
</head>
<body>
  <div id="root" class="card">
    <p class="empty">Waiting for finalized camNC design data…</p>
  </div>
<script>
(function () {
  const root = document.getElementById('root');

  function safeHttpUrl(raw) {
    if (typeof raw !== 'string') return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
    } catch {}
    return null;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function renderPreview(data) {
    if (!data || typeof data !== 'object') return;
    root.replaceChildren();

    const header = el('div', 'header');
    header.appendChild(el('h1', 'title', data.title || 'camNC Design Draft'));
    const badges = el('div', 'badges');
    badges.appendChild(el('span', 'badge', data.mode === 'proposal' ? 'Proposal' : 'New design'));
    if (typeof data.revisionSeq === 'number') {
      badges.appendChild(el('span', 'badge', 'Rev #' + data.revisionSeq));
    }
    header.appendChild(badges);
    root.appendChild(header);

    if (data.summary) {
      root.appendChild(el('p', 'summary', data.summary));
    }

    const metrics = el('div', 'metrics');
    if (Array.isArray(data.overallSize) && data.overallSize.length === 3) {
      const box = el('div');
      box.appendChild(el('span', 'metric-label', 'Overall dimensions (W × D × H)'));
      box.appendChild(el('strong', '', data.overallSize.join(' × ') + ' mm'));
      metrics.appendChild(box);
    }
    const partCount = Array.isArray(data.parts) ? data.parts.length : 0;
    const countBox = el('div');
    countBox.appendChild(el('span', 'metric-label', 'Parts'));
    countBox.appendChild(el('strong', '', String(partCount)));
    metrics.appendChild(countBox);
    if (metrics.childElementCount > 0) root.appendChild(metrics);

    if (Array.isArray(data.parts) && data.parts.length > 0) {
      root.appendChild(el('div', 'section-title', 'Parts'));
      const table = el('table', 'parts');
      const thead = el('thead');
      const headRow = el('tr');
      for (const label of ['Part', 'Thickness', 'Outline', 'Cuts / Holes']) {
        headRow.appendChild(el('th', '', label));
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = el('tbody');
      for (const part of data.parts) {
        const tr = el('tr');
        tr.appendChild(el('td', '', part.name || 'Part'));
        tr.appendChild(el('td', '', part.thickness !== undefined ? part.thickness + ' mm' : '—'));
        const outline = Array.isArray(part.outline) ? part.outline.join(' × ') + ' mm' : '—';
        tr.appendChild(el('td', '', outline));
        const cuts = typeof part.cuts === 'number' ? part.cuts : 0;
        const holes = typeof part.holes === 'number' ? part.holes : 0;
        tr.appendChild(el('td', '', cuts + ' cuts, ' + holes + ' holes'));
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      root.appendChild(table);
    }

    const warnings = Array.isArray(data.warnings) ? data.warnings : [];
    const notes = Array.isArray(data.cutterFitNotes) ? data.cutterFitNotes : [];
    if (warnings.length > 0 || notes.length > 0) {
      root.appendChild(el('div', 'section-title', 'Warnings & Fit Notes'));
      const list = el('ul', 'warnings');
      for (const warning of warnings) {
        const msg = typeof warning === 'string' ? warning : (warning && warning.message) || '';
        const code = warning && warning.code ? '[' + warning.code + '] ' : '';
        if (msg) list.appendChild(el('li', 'warning-item', code + msg));
      }
      for (const note of notes) {
        if (typeof note === 'string' && note) list.appendChild(el('li', 'warning-item', note));
      }
      root.appendChild(list);
    }

    const openUrl = safeHttpUrl(data.openUrl);
    if (openUrl) {
      const actions = el('div', 'actions');
      const link = el('a', 'open-btn', 'Open in camNC');
      link.href = openUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      actions.appendChild(link);
      root.appendChild(actions);
    }
  }

  function extractPayload(params) {
    if (!params || typeof params !== 'object') return null;
    if (params.structuredContent && typeof params.structuredContent === 'object') {
      return params.structuredContent;
    }
    if (Array.isArray(params.content)) {
      for (const block of params.content) {
        if (block && block.type === 'text' && typeof block.text === 'string') {
          try {
            return JSON.parse(block.text);
          } catch {}
        }
      }
    }
    if (params.openUrl || params.draftId) return params;
    return null;
  }

  function postToHost(payload) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(payload, '*');
    }
  }

  window.addEventListener('message', function (event) {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.id === 1 && msg.result !== undefined) {
      postToHost({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
      return;
    }

    if (msg.method === 'ui/resource-teardown' && msg.id !== undefined) {
      postToHost({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }

    if (
      msg.method === 'ui/notifications/tool-result' ||
      msg.method === 'ui/notifications/tool-input' ||
      msg.method === 'toolResult'
    ) {
      const payload = extractPayload(msg.params || msg);
      if (payload) renderPreview(payload);
    }
  });

  postToHost({
    jsonrpc: '2.0',
    id: 1,
    method: 'ui/initialize',
    params: {
      appInfo: { name: 'camnc-preview', version: '1.0.0' },
      appCapabilities: {},
      protocolVersion: '2026-01-26',
    },
  });
})();
</script>
</body>
</html>
`;
}
