/** Minimum rendered stroke width in canvas pixels so anti-aliased thin strokes stay above `inkMask`'s 0.5 threshold. */
const kMinStrokePx = 1.6;
const kXlinkNs = 'http://www.w3.org/1999/xlink';
const kSvgNs = 'http://www.w3.org/2000/svg';
const kMaxUseDepth = 32;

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
const kInvisibleStrokes = new Set(['none', 'transparent', 'initial', 'unset']);
const kGraphicsTags = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'textpath']);
const kUseOmittedAttrs = new Set(['href', 'xlink:href', 'x', 'y', 'width', 'height', 'id']);

type Mat2D = [number, number, number, number, number, number];
const kIdentityMat: Mat2D = [1, 0, 0, 1, 0, 0];

interface ViewportSize {
  w: number;
  h: number;
}

interface InheritedStroke {
  stroke: string | undefined;
  strokeOpacity: string | undefined;
  strokeWidth: InheritedStrokeWidth;
}

/** Absolute SVG/CSS lengths in CSS pixels (unitless counts as px / user units); relative or non-positive lengths return undefined. */
export function svgLengthPx(length: string | null | undefined): number | undefined {
  const match = length?.trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(px|mm|cm|in|pt|pc|q)?$/i);
  if (!match) return undefined;
  const px = Number(match[1]) * kPxPerUnit[match[2]?.toLowerCase() ?? 'px'];
  return Number.isFinite(px) && px > 0 ? px : undefined;
}

function svgSignedLengthPx(length: string | null | undefined): number | undefined {
  const match = length?.trim().match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(px|mm|cm|in|pt|pc|q)?$/i);
  if (!match) return undefined;
  const px = Number(match[1]) * kPxPerUnit[match[2]?.toLowerCase() ?? 'px'];
  return Number.isFinite(px) ? px : undefined;
}

function resolveViewportLength(length: string | null | undefined, parentDim: number): number | undefined {
  if (length === null || length === undefined) return parentDim;
  const trimmed = length.trim();
  if (!trimmed) return parentDim;
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1));
    return Number.isFinite(pct) && pct >= 0 ? (pct / 100) * parentDim : undefined;
  }
  const px = svgSignedLengthPx(trimmed);
  return px !== undefined && px >= 0 ? px : undefined;
}

function mulMat(m1: Mat2D, m2: Mat2D): Mat2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

/** Conservative positive stroke scale of a 2D affine matrix (`0` when singular or non-finite). */
export function minPositiveAxisScale(mat: readonly number[]): number {
  const [a, b, c, d] = mat;
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(d)) return 0;
  const det = Math.abs(a * d - b * c);
  if (det === 0) return 0;
  const s1 = a * a + b * b + c * c + d * d;
  const t1 = Math.sqrt(s1 + 2 * det);
  const t2 = Math.sqrt(Math.max(0, s1 - 2 * det));
  const sigmaMin = (2 * det) / (t1 + t2);
  return Number.isFinite(sigmaMin) && sigmaMin > 0 ? sigmaMin : 0;
}

function parseTransformAttr(raw: string | null): Mat2D {
  if (!raw?.trim()) return kIdentityMat;
  let mat: Mat2D = kIdentityMat;
  const fnRe = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  const numRe = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/g;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(raw)) !== null) {
    const name = match[1]!;
    const nums = (match[2]!.match(numRe) ?? []).map(Number);
    if (nums.some(n => !Number.isFinite(n))) continue;
    let next: Mat2D | undefined;
    if (name === 'matrix' && nums.length === 6) {
      next = [nums[0]!, nums[1]!, nums[2]!, nums[3]!, nums[4]!, nums[5]!];
    } else if (name === 'translate' && (nums.length === 1 || nums.length === 2)) {
      next = [1, 0, 0, 1, nums[0]!, nums[1] ?? 0];
    } else if (name === 'scale' && (nums.length === 1 || nums.length === 2)) {
      next = [nums[0]!, 0, 0, nums[1] ?? nums[0]!, 0, 0];
    } else if (name === 'rotate' && (nums.length === 1 || nums.length === 3)) {
      const rad = (nums[0]! * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rot: Mat2D = [cos, sin, -sin, cos, 0, 0];
      if (nums.length === 3) {
        const cx = nums[1]!;
        const cy = nums[2]!;
        next = mulMat(mulMat([1, 0, 0, 1, cx, cy], rot), [1, 0, 0, 1, -cx, -cy]);
      } else {
        next = rot;
      }
    } else if (name === 'skewX' && nums.length === 1) {
      next = [1, 0, Math.tan((nums[0]! * Math.PI) / 180), 1, 0, 0];
    } else if (name === 'skewY' && nums.length === 1) {
      next = [1, Math.tan((nums[0]! * Math.PI) / 180), 0, 1, 0, 0];
    }
    if (next) mat = mulMat(mat, next);
  }
  return mat;
}

function parseViewBox(raw: string | null): [number, number, number, number] | undefined {
  if (!raw?.trim()) return undefined;
  const nums = raw
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (nums.length !== 4 || nums.some(n => !Number.isFinite(n))) return undefined;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function viewBoxScaleMatrix(
  viewBox: [number, number, number, number] | undefined,
  viewportW: number | undefined,
  viewportH: number | undefined,
  preserveAspectRatio: string | null
): { mat: Mat2D; nextViewport: ViewportSize } {
  if (viewportW === 0 || viewportH === 0) {
    return { mat: [0, 0, 0, 0, 0, 0], nextViewport: { w: 0, h: 0 } };
  }
  if (!viewBox) {
    return {
      mat: kIdentityMat,
      nextViewport: { w: viewportW ?? 0, h: viewportH ?? 0 },
    };
  }
  const [, , vbW, vbH] = viewBox;
  if (vbW <= 0 || vbH <= 0 || viewportW === undefined || viewportH === undefined) {
    return { mat: [0, 0, 0, 0, 0, 0], nextViewport: { w: 0, h: 0 } };
  }
  const sx = viewportW / vbW;
  const sy = viewportH / vbH;
  const par = preserveAspectRatio?.trim().split(/\s+/) ?? [];
  if (par[0] === 'none') {
    return { mat: [sx, 0, 0, sy, 0, 0], nextViewport: { w: vbW, h: vbH } };
  }
  const uniform = par[1] === 'slice' ? Math.max(sx, sy) : Math.min(sx, sy);
  return { mat: [uniform, 0, 0, uniform, 0, 0], nextViewport: { w: vbW, h: vbH } };
}

function stripImportant(value: string): string {
  return value.replace(/\s*!important\s*$/i, '').trim();
}

function isInheritKeyword(value: string | null | undefined): boolean {
  return value !== null && value !== undefined && stripImportant(value).toLowerCase() === 'inherit';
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
  if (!stroke || kInvisibleStrokes.has(stroke) || stroke === 'inherit') return false;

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
  options: { stripRootSizing: boolean; appendMissingStrokeWidth: boolean; clampStrokeWidth: boolean }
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
      if (isInheritKeyword(decl.value)) {
        kept.push(decl.raw);
        continue;
      }
      hasStrokeWidth = true;
      const parsed = parseCssStrokeWidth(decl.value);
      if (parsed) {
        if (options.clampStrokeWidth && minScale > 0 && parsed.userPx * minScale < kMinStrokePx) {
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
    if (decl.prop === 'stroke' && !isInheritKeyword(decl.value)) stroke = decl.value;
    else if (decl.prop === 'stroke-opacity' && !isInheritKeyword(decl.value)) strokeOpacity = decl.value;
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
      clampStrokeWidth: true,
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

function collectIdMap(root: Element): Map<string, Element> {
  const map = new Map<string, Element>();
  const rootId = root.getAttribute('id');
  if (rootId) map.set(rootId, root);
  for (const el of root.querySelectorAll('[id]')) {
    const id = el.getAttribute('id');
    if (id && !map.has(id)) map.set(id, el);
  }
  return map;
}

function stripIds(el: Element): void {
  el.removeAttribute('id');
  for (const desc of el.querySelectorAll('[id]')) desc.removeAttribute('id');
}

function expandUseElement(
  useEl: Element,
  idMap: Map<string, Element> | undefined,
  activeIds: Set<string>
): { status: 'expanded'; wrapper: Element; nextActiveIds: Set<string> } | { status: 'cycle' } | { status: 'unresolved' } {
  const rawHref = useEl.getAttribute('href') ?? useEl.getAttributeNS(kXlinkNs, 'href') ?? useEl.getAttribute('xlink:href');
  if (!rawHref || !rawHref.startsWith('#')) return { status: 'unresolved' };
  const targetId = rawHref.slice(1);
  if (!targetId) return { status: 'unresolved' };
  if (activeIds.has(targetId) || activeIds.size >= kMaxUseDepth) return { status: 'cycle' };
  const template = idMap?.get(targetId);
  if (!template) return { status: 'unresolved' };

  const doc = useEl.ownerDocument;
  const wrapper = doc.createElementNS(kSvgNs, 'g');
  for (const attr of Array.from(useEl.attributes)) {
    const lower = attr.name.toLowerCase();
    if (kUseOmittedAttrs.has(lower) || (attr.namespaceURI === kXlinkNs && attr.localName === 'href')) continue;
    if (attr.namespaceURI) wrapper.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
    else wrapper.setAttribute(attr.name, attr.value);
  }

  const rawX = useEl.getAttribute('x');
  const rawY = useEl.getAttribute('y');
  const useW = useEl.getAttribute('width');
  const useH = useEl.getAttribute('height');
  const cloned = template.cloneNode(true) as Element;
  stripIds(cloned);

  let inner: Element = cloned;
  if (template.localName === 'symbol') {
    const nestedSvg = doc.createElementNS(kSvgNs, 'svg');
    for (const attr of Array.from(cloned.attributes)) {
      if (attr.namespaceURI) nestedSvg.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
      else nestedSvg.setAttribute(attr.name, attr.value);
    }
    while (cloned.firstChild) nestedSvg.appendChild(cloned.firstChild);
    if (useW !== null) nestedSvg.setAttribute('width', useW);
    else if (!nestedSvg.hasAttribute('width')) nestedSvg.setAttribute('width', '100%');
    if (useH !== null) nestedSvg.setAttribute('height', useH);
    else if (!nestedSvg.hasAttribute('height')) nestedSvg.setAttribute('height', '100%');
    if (rawX !== null) nestedSvg.setAttribute('x', rawX);
    if (rawY !== null) nestedSvg.setAttribute('y', rawY);
    inner = nestedSvg;
  } else if (template.localName === 'svg') {
    if (useW !== null) cloned.setAttribute('width', useW);
    if (useH !== null) cloned.setAttribute('height', useH);
    if (rawX !== null) cloned.setAttribute('x', rawX);
    if (rawY !== null) cloned.setAttribute('y', rawY);
  } else {
    const ux = svgSignedLengthPx(rawX) ?? 0;
    const uy = svgSignedLengthPx(rawY) ?? 0;
    if (ux !== 0 || uy !== 0) {
      const existing = wrapper.getAttribute('transform')?.trim();
      wrapper.setAttribute('transform', existing ? `${existing} translate(${ux} ${uy})` : `translate(${ux} ${uy})`);
    }
  }

  wrapper.appendChild(inner);
  const nextActiveIds = new Set(activeIds);
  nextActiveIds.add(targetId);
  return { status: 'expanded', wrapper, nextActiveIds };
}

function normalizeElementTree(
  el: Element,
  isRoot: boolean,
  parentMat: Mat2D,
  parentViewport: ViewportSize,
  inherited: InheritedStroke,
  idMap: Map<string, Element> | undefined,
  activeIds: Set<string>
): void {
  const vectorEffectAttr = el.getAttribute('vector-effect');
  if (vectorEffectAttr !== null && vectorEffectAttr.trim().toLowerCase() === 'non-scaling-stroke') {
    el.removeAttribute('vector-effect');
  }

  const transformMat = parseTransformAttr(el.getAttribute('transform'));
  let elMat = mulMat(parentMat, transformMat);
  let nextViewport = parentViewport;
  if (!isRoot && el.localName === 'svg') {
    const w = resolveViewportLength(el.getAttribute('width'), parentViewport.w);
    const h = resolveViewportLength(el.getAttribute('height'), parentViewport.h);
    const vb = parseViewBox(el.getAttribute('viewBox'));
    const svgView = viewBoxScaleMatrix(vb, w, h, el.getAttribute('preserveAspectRatio'));
    elMat = mulMat(elMat, svgView.mat);
    nextViewport = svgView.nextViewport;
  }

  const localScale = minPositiveAxisScale(elMat);
  const localMinStrokeUser = localScale > 0 ? kMinStrokePx / localScale : 0;
  const isGraphics = kGraphicsTags.has(el.localName.toLowerCase());

  let ownStrokeWidth: InheritedStrokeWidth;
  let styleHasStrokeWidth = false;
  let styleStroke: string | undefined;
  let styleStrokeOpacity: string | undefined;

  const rawStyle = el.getAttribute('style');
  if (rawStyle !== null) {
    const res = normalizeDeclarations(stripCssComments(rawStyle), localScale, localMinStrokeUser, {
      stripRootSizing: isRoot,
      appendMissingStrokeWidth: false,
      clampStrokeWidth: isGraphics,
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

  const rawStrokeWidthAttr = el.getAttribute('stroke-width');
  const strokeWidthAttr = rawStrokeWidthAttr !== null && !isInheritKeyword(rawStrokeWidthAttr) ? rawStrokeWidthAttr : null;
  if (!styleHasStrokeWidth && strokeWidthAttr !== null) {
    const userPx = svgLengthPx(strokeWidthAttr);
    if (userPx !== undefined) {
      if (isGraphics && localScale > 0 && userPx * localScale < kMinStrokePx) {
        el.setAttribute('stroke-width', String(localMinStrokeUser));
        ownStrokeWidth = localMinStrokeUser;
      } else {
        ownStrokeWidth = userPx;
      }
    } else {
      ownStrokeWidth = 'non-clampable';
    }
  }

  const rawStrokeAttr = el.getAttribute('stroke');
  const strokeAttr = rawStrokeAttr !== null && !isInheritKeyword(rawStrokeAttr) ? rawStrokeAttr : undefined;
  const rawOpacityAttr = el.getAttribute('stroke-opacity');
  const opacityAttr = rawOpacityAttr !== null && !isInheritKeyword(rawOpacityAttr) ? rawOpacityAttr : undefined;

  const effectiveStroke = styleStroke ?? strokeAttr ?? inherited.stroke;
  const effectiveStrokeOpacity = styleStrokeOpacity ?? opacityAttr ?? inherited.strokeOpacity;
  const hasVisibleStroke = isVisibleStrokeColor(effectiveStroke) && !isZeroOpacity(effectiveStrokeOpacity);

  if (isGraphics && !styleHasStrokeWidth && strokeWidthAttr === null && hasVisibleStroke && localScale > 0) {
    const baseWidth = inherited.strokeWidth === undefined ? 1 : inherited.strokeWidth;
    if (typeof baseWidth === 'number' && baseWidth * localScale < kMinStrokePx) {
      el.setAttribute('stroke-width', String(localMinStrokeUser));
      ownStrokeWidth = localMinStrokeUser;
    }
  }

  const nextInherited: InheritedStroke = {
    stroke: effectiveStroke,
    strokeOpacity: effectiveStrokeOpacity,
    strokeWidth: ownStrokeWidth ?? inherited.strokeWidth,
  };

  for (const child of Array.from(el.children)) {
    if (child.localName === 'defs' || child.localName === 'symbol') continue;
    if (child.localName === 'use') {
      const expanded = expandUseElement(child, idMap, activeIds);
      if (expanded.status === 'expanded') {
        child.replaceWith(expanded.wrapper);
        normalizeElementTree(expanded.wrapper, false, elMat, nextViewport, nextInherited, idMap, expanded.nextActiveIds);
      } else if (expanded.status === 'cycle') {
        child.remove();
      }
      continue;
    }
    normalizeElementTree(child, false, elMat, nextViewport, nextInherited, idMap, activeIds);
  }
}

/**
 * Normalizes an SVG DOM before rasterization for outline tracing:
 * - Removes root inline sizing declarations (`width`, `height`, `min-*`, `max-*`) so explicit pixel viewport attributes win.
 * - Strips `vector-effect="non-scaling-stroke"` from attributes, inline styles, and `<style>` rules.
 * - Expands `<use>` references safely (with cycle detection) without mutating shared `<defs>`/`<symbol>` templates.
 * - Raises sub-pixel visible strokes (`< 1.6 px` on the target raster) to `1.6 px` equivalent in local user coordinates.
 */
export function normalizeSvgForOutline(svg: Element, renderW: number, renderH: number, vbW: number, vbH: number): void {
  const rawMinScale = Math.min(renderW / vbW, renderH / vbH);
  const minScale = Number.isFinite(rawMinScale) && rawMinScale > 0 ? rawMinScale : 0;
  const minStrokeUser = minScale > 0 ? kMinStrokePx / minScale : 0;
  const rootMat: Mat2D = minScale > 0 ? [minScale, 0, 0, minScale, 0, 0] : [0, 0, 0, 0, 0, 0];
  const rootViewport: ViewportSize = {
    w: Number.isFinite(vbW) && vbW > 0 ? vbW : 0,
    h: Number.isFinite(vbH) && vbH > 0 ? vbH : 0,
  };
  const idMap = svg.querySelector('use') ? collectIdMap(svg.cloneNode(true) as Element) : undefined;

  normalizeElementTree(
    svg,
    true,
    rootMat,
    rootViewport,
    { stroke: undefined, strokeOpacity: undefined, strokeWidth: undefined },
    idMap,
    new Set()
  );

  if (minScale > 0) {
    for (const styleEl of svg.querySelectorAll('style')) {
      const rawCss = styleEl.textContent;
      if (!rawCss?.trim()) continue;
      const normalized = normalizeStylesheet(rawCss, minScale, minStrokeUser);
      if (normalized !== undefined) styleEl.textContent = normalized;
    }
  }
}
