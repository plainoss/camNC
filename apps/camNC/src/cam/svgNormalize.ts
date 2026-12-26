/** Minimum rendered stroke width in canvas pixels so anti-aliased thin strokes stay above `inkMask`'s 0.5 threshold. */
const kMinStrokePx = 1.6;

const kPxPerUnit: Record<string, number> = {
  px: 1,
  mm: 96 / 25.4,
  cm: 96 / 2.54,
  in: 96,
  pt: 96 / 72,
  pc: 16,
  q: 96 / 101.6,
};

const kRootSizingProps = new Set(['width', 'height', 'min-width', 'max-width', 'min-height', 'max-height']);
const kInvisibleStrokes = new Set(['none', 'transparent', 'inherit', 'initial', 'unset']);

/** Absolute SVG/CSS lengths in CSS pixels (unitless counts as px / user units); relative or non-positive lengths return undefined. */
export function svgLengthPx(length: string | null | undefined): number | undefined {
  const match = length?.trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(px|mm|cm|in|pt|pc|q)?$/i);
  if (!match) return undefined;
  const px = Number(match[1]) * kPxPerUnit[match[2]?.toLowerCase() ?? 'px'];
  return Number.isFinite(px) && px > 0 ? px : undefined;
}

function stripImportant(value: string): string {
  return value.replace(/\s*!important\s*$/i, '').trim();
}

function isZeroAlphaToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  const num = trimmed.endsWith('%') ? Number(trimmed.slice(0, -1)) : Number(trimmed);
  return Number.isFinite(num) && num <= 0;
}

function isVisibleStrokeColor(rawStroke: string | null | undefined): boolean {
  if (!rawStroke) return false;
  const stroke = stripImportant(rawStroke).toLowerCase();
  if (!stroke || kInvisibleStrokes.has(stroke)) return false;

  if (/^#[0-9a-f]{4}$/.test(stroke) && stroke[4] === '0') return false;
  if (/^#[0-9a-f]{8}$/.test(stroke) && stroke.slice(7) === '00') return false;

  const slashMatch = stroke.match(/\/\s*([^/)]+)\s*\)$/);
  if (slashMatch && isZeroAlphaToken(slashMatch[1]!)) return false;

  const funcMatch = stroke.match(/^(?:rgba|hsla)\(([^)]+)\)$/);
  if (funcMatch) {
    const parts = funcMatch[1]!.split(',');
    if (parts.length === 4 && isZeroAlphaToken(parts[3]!)) return false;
  }

  return true;
}

function isZeroOpacity(rawOpacity: string | null | undefined): boolean {
  if (!rawOpacity) return false;
  return isZeroAlphaToken(stripImportant(rawOpacity));
}

function stripCssComments(css: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < css.length; ) {
    const ch = css[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < css.length) {
        out += css.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      out += ' ';
      i = end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

interface CssDeclaration {
  prop: string;
  value: string;
  raw: string;
}

function splitCssDeclarations(body: string): CssDeclaration[] {
  const result: CssDeclaration[] = [];
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let start = 0;

  const pushSlice = (end: number) => {
    const raw = body.slice(start, end).trim();
    if (!raw) return;
    const colon = raw.indexOf(':');
    if (colon === -1) return;
    const prop = raw.slice(0, colon).trim().toLowerCase();
    const value = raw.slice(colon + 1).trim();
    if (prop) result.push({ prop, value, raw });
  };

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < body.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth--;
    } else if (ch === ';' && parenDepth === 0) {
      pushSlice(i);
      start = i + 1;
    }
  }
  pushSlice(body.length);
  return result;
}

function parseCssStrokeWidth(rawValue: string): { userPx: number; important: boolean } | undefined {
  const match = rawValue.trim().match(/^(.*?)(?:\s*(!important))?$/i);
  if (!match) return undefined;
  const userPx = svgLengthPx(match[1]);
  if (userPx === undefined) return undefined;
  return { userPx, important: Boolean(match[2]) };
}

type InheritedStrokeWidth = number | 'non-clampable' | undefined;

interface NormalizedDecls {
  changed: boolean;
  text: string;
  hasStrokeWidth: boolean;
  strokeWidth: InheritedStrokeWidth;
  stroke: string | undefined;
  strokeOpacity: string | undefined;
}

function normalizeDeclarations(
  body: string,
  minScale: number,
  minStrokeUser: number,
  options: { stripRootSizing: boolean; appendMissingStrokeWidth: boolean }
): NormalizedDecls {
  const decls = splitCssDeclarations(body);
  const kept: string[] = [];
  let changed = false;
  let hasStrokeWidth = false;
  let strokeWidth: InheritedStrokeWidth;
  let stroke: string | undefined;
  let strokeOpacity: string | undefined;

  for (const decl of decls) {
    if (options.stripRootSizing && kRootSizingProps.has(decl.prop)) {
      changed = true;
      continue;
    }
    if (decl.prop === 'vector-effect' && stripImportant(decl.value).toLowerCase() === 'non-scaling-stroke') {
      changed = true;
      continue;
    }
    if (decl.prop === 'stroke-width') {
      hasStrokeWidth = true;
      const parsed = parseCssStrokeWidth(decl.value);
      if (parsed && minScale > 0) {
        if (parsed.userPx * minScale < kMinStrokePx) {
          kept.push(`stroke-width:${minStrokeUser}px${parsed.important ? ' !important' : ''}`);
          strokeWidth = minStrokeUser;
          changed = true;
          continue;
        }
        strokeWidth = parsed.userPx;
      } else {
        strokeWidth = 'non-clampable';
      }
      kept.push(decl.raw);
      continue;
    }
    if (decl.prop === 'stroke') stroke = decl.value;
    else if (decl.prop === 'stroke-opacity') strokeOpacity = decl.value;
    kept.push(decl.raw);
  }

  let appended = false;
  if (
    options.appendMissingStrokeWidth &&
    !hasStrokeWidth &&
    minScale > 0 &&
    minScale < kMinStrokePx &&
    isVisibleStrokeColor(stroke) &&
    !isZeroOpacity(strokeOpacity)
  ) {
    kept.push(`stroke-width:${minStrokeUser}px`);
    hasStrokeWidth = true;
    strokeWidth = minStrokeUser;
    changed = true;
    appended = true;
  }

  const text = kept.join(';') + (appended ? ';' : '');
  return { changed, text, hasStrokeWidth, strokeWidth, stroke, strokeOpacity };
}

function normalizeStylesheet(rawCss: string, minScale: number, minStrokeUser: number): string | undefined {
  const css = stripCssComments(rawCss);
  const stack: { openBraceIdx: number; hasChildBrace: boolean }[] = [];
  const leafBlocks: { start: number; end: number }[] = [];
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < css.length; i++) {
    const ch = css[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < css.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '{') {
      if (stack.length > 0) stack[stack.length - 1]!.hasChildBrace = true;
      stack.push({ openBraceIdx: i, hasChildBrace: false });
    } else if (ch === '}') {
      const top = stack.pop();
      if (top && !top.hasChildBrace) {
        leafBlocks.push({ start: top.openBraceIdx + 1, end: i });
      }
    }
  }

  let anyChanged = false;
  let out = '';
  let cursor = 0;
  for (const { start, end } of leafBlocks) {
    const res = normalizeDeclarations(css.slice(start, end), minScale, minStrokeUser, {
      stripRootSizing: false,
      appendMissingStrokeWidth: true,
    });
    if (res.changed) {
      anyChanged = true;
      out += css.slice(cursor, start) + res.text;
      cursor = end;
    }
  }
  if (!anyChanged) return undefined;
  return out + css.slice(cursor);
}

function normalizeElementTree(
  el: Element,
  isRoot: boolean,
  minScale: number,
  minStrokeUser: number,
  inheritedStrokeWidth: InheritedStrokeWidth
): void {
  const vectorEffectAttr = el.getAttribute('vector-effect');
  if (vectorEffectAttr !== null && vectorEffectAttr.trim().toLowerCase() === 'non-scaling-stroke') {
    el.removeAttribute('vector-effect');
  }

  let ownStrokeWidth: InheritedStrokeWidth;
  let styleHasStrokeWidth = false;
  let styleStroke: string | undefined;
  let styleStrokeOpacity: string | undefined;

  const rawStyle = el.getAttribute('style');
  if (rawStyle !== null) {
    const res = normalizeDeclarations(stripCssComments(rawStyle), minScale, minStrokeUser, {
      stripRootSizing: isRoot,
      appendMissingStrokeWidth: false,
    });
    styleHasStrokeWidth = res.hasStrokeWidth;
    if (res.hasStrokeWidth) ownStrokeWidth = res.strokeWidth;
    styleStroke = res.stroke;
    styleStrokeOpacity = res.strokeOpacity;
    if (res.changed) {
      if (res.text) el.setAttribute('style', res.text);
      else el.removeAttribute('style');
    }
  }

  const strokeWidthAttr = el.getAttribute('stroke-width');
  if (!styleHasStrokeWidth && strokeWidthAttr !== null && minScale > 0) {
    const userPx = svgLengthPx(strokeWidthAttr);
    if (userPx !== undefined) {
      if (userPx * minScale < kMinStrokePx) {
        el.setAttribute('stroke-width', String(minStrokeUser));
        ownStrokeWidth = minStrokeUser;
      } else {
        ownStrokeWidth = userPx;
      }
    } else {
      ownStrokeWidth = 'non-clampable';
    }
  }

  const effectiveStroke = styleStroke ?? el.getAttribute('stroke');
  const effectiveStrokeOpacity = styleStrokeOpacity ?? el.getAttribute('stroke-opacity');
  const hasVisibleStroke = isVisibleStrokeColor(effectiveStroke) && !isZeroOpacity(effectiveStrokeOpacity);

  if (
    !styleHasStrokeWidth &&
    strokeWidthAttr === null &&
    hasVisibleStroke &&
    inheritedStrokeWidth === undefined &&
    minScale > 0 &&
    minScale < kMinStrokePx
  ) {
    el.setAttribute('stroke-width', String(minStrokeUser));
    ownStrokeWidth = minStrokeUser;
  }

  const nextInherited = ownStrokeWidth ?? inheritedStrokeWidth;
  for (const child of el.children) {
    normalizeElementTree(child, false, minScale, minStrokeUser, nextInherited);
  }
}

/**
 * Normalizes an SVG DOM before rasterization for outline tracing:
 * - Removes root inline sizing declarations (`width`, `height`, `min-*`, `max-*`) so explicit pixel viewport attributes win.
 * - Strips `vector-effect="non-scaling-stroke"` from attributes, inline styles, and `<style>` rules.
 * - Raises sub-pixel visible strokes (`< 1.6 px` on the target raster) to `1.6 px` equivalent in user coordinates.
 */
export function normalizeSvgForOutline(svg: Element, renderW: number, renderH: number, vbW: number, vbH: number): void {
  const rawMinScale = Math.min(renderW / vbW, renderH / vbH);
  const minScale = Number.isFinite(rawMinScale) && rawMinScale > 0 ? rawMinScale : 0;
  const minStrokeUser = minScale > 0 ? kMinStrokePx / minScale : 0;

  normalizeElementTree(svg, true, minScale, minStrokeUser, undefined);

  if (minScale > 0) {
    for (const styleEl of svg.querySelectorAll('style')) {
      const rawCss = styleEl.textContent;
      if (!rawCss?.trim()) continue;
      const normalized = normalizeStylesheet(rawCss, minScale, minStrokeUser);
      if (normalized !== undefined) styleEl.textContent = normalized;
    }
  }
}
