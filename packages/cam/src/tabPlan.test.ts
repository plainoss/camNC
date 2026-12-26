import { describe, expect, it } from 'vitest';
import { camBoard, type BoardSpec } from './board';
import type { PartFeatures } from './features';
import { toGcode } from './gcode';
import { checkGcodeSafety } from './safety';
import { holdCheck } from './hold';
import { candidates, curvedSpots, freePartsProgram, planTabs } from './tabPlan';
import { DEFAULT_TABS } from './toolpaths';

const rect = (x0: number, y0: number, x1: number, y1: number) => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];
const plain = (): PartFeatures => {
  const outline = rect(0, 0, 200, 100);
  return {
    thickness: 8,
    footprint: [outline],
    outlines: [outline],
    throughHoles: [],
    levels: [],
    pockets: [],
    bottomFaces: [],
    slopedArea: 0,
  };
};
/** Two parts 8 mm apart and 5.2 mm from the edge: after the cuts, nothing beyond them is wide enough to hold a tab. */
const tight = (over: Partial<BoardSpec> = {}): BoardSpec => ({
  id: 'a',
  name: 'A',
  w: 210.4,
  h: 218.4,
  thickness: 8,
  holdDown: 'tabs',
  tabs: DEFAULT_TABS,
  parts: [
    { id: 'a', name: 'a', features: plain(), size: [200, 100, 8], x: 5.2, y: 5.2, rotated: false },
    { id: 'b', name: 'b', features: plain(), size: [200, 100, 8], x: 5.2, y: 113.2, rotated: false },
  ],
  ...over,
});

/** Room all around: every edge faces stock that holds. */
const roomy = (parts: BoardSpec['parts'], w = 240, h = 140): BoardSpec => ({
  id: 'r',
  name: 'R',
  w,
  h,
  thickness: 8,
  holdDown: 'tabs',
  tabs: DEFAULT_TABS,
  parts,
});

describe('tab placement', () => {
  it('only straight runs, off their ends: none on a curve', () => {
    const arc = Array.from({ length: 60 }, (_, i) => ({ x: 50 * Math.cos(i / 20), y: 50 * Math.sin(i / 20) }));
    expect(candidates(arc, 8)).toEqual([]);
    const line = candidates(
      [
        { x: 0, y: 0 },
        { x: 30, y: 0 },
      ],
      8
    );
    expect(line.length).toBeGreaterThan(3);
    for (const c of line) expect(c.at.x >= 5 && c.at.x <= 25).toBe(true);
  });

  describe('round parts', () => {
    const arc = (cx: number, cy: number, r: number, from: number, to: number, step: number) =>
      Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => ({
        x: cx + r * Math.cos(((from + i * step) * Math.PI) / 180),
        y: cy + r * Math.sin(((from + i * step) * Math.PI) / 180),
      }));
    const shaped = (loop: { x: number; y: number }[], w: number, h: number, boardW: number, boardH: number, at: number) => {
      const f = { ...plain(), footprint: [loop], outlines: [loop] };
      return roomy([{ id: 'p', name: 'p', features: f, size: [w, h, 8], x: at, y: at, rotated: false }], boardW, boardH);
    };
    // Straight edges facing left and up only: on a board fitted to it, with the margin it gets by default.
    const teardrop = () => shaped([...arc(28.3, 28.3, 28.3, -180, 45, 3), ...arc(5, 68.6, 5, 45, 180, 5)], 56.6, 73.6, 70, 87, 6.7);
    const disc = () => shaped(arc(30, 30, 30, 0, 357, 3), 60, 60, 74, 74, 7);

    it.each([
      ['a teardrop', teardrop],
      ['a disc', disc],
    ])('holds %s by tabs on opposite sides, and the hold check agrees', (_, make) => {
      const b = make();
      const h = planTabs(b, {}).get('p')!;
      expect(h.how).toBe('placed');
      expect(h.tabs.length).toBeGreaterThanOrEqual(2);
      const cam = camBoard(b, {});
      expect(holdCheck(cam, b).every(c => c.ok)).toBe(true);
    });

    it('a teardrop takes the round below, and the straight edge above', () => {
      const h = planTabs(teardrop(), {}).get('p')!;
      expect(h.tabs.some(t => t.y < 10)).toBe(true);
      // On the path along the straight diagonal, from (5 + 3.5, 72.1) to (48.3, 48.3), 6.7 mm in from the board's corner.
      const top = h.tabs.find(t => t.y > 40)!;
      expect(Math.abs((top.x - 6.7 - 8.5) * 0.5 + (top.y - 6.7 - 72.1) * 0.87)).toBeLessThan(20);
    });

    it('takes gentle curves but no corners, rounded or sharp', () => {
      expect(curvedSpots(arc(0, 0, 50, 0, 357, 3), 8, 10).length).toBeGreaterThan(20);
      // 90° corners with a small round: nothing within reach of them.
      const rounded = [
        ...arc(197, 3, 3, -90, 0, 10),
        ...arc(197, 97, 3, 0, 90, 10),
        ...arc(3, 97, 3, 90, 180, 10),
        ...arc(3, 3, 3, 180, 270, 10),
      ];
      const spots = curvedSpots(rounded, 8, 10);
      expect(spots.length).toBeGreaterThan(0);
      for (const c of spots) expect((c.at.x < 9 || c.at.x > 191) && (c.at.y < 9 || c.at.y > 91)).toBe(false);
      for (const c of curvedSpots(rect(0, 0, 200, 100), 8, 10))
        expect((c.at.x < 10 || c.at.x > 190) && (c.at.y < 10 || c.at.y > 90)).toBe(false);
    });
  });

  it('a few tabs on two opposite sides, spread along them, off the corners: none in a notch', () => {
    // A U: a 40 mm notch in the middle of the top edge, its floor facing the free area too.
    const u = [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 100 },
      { x: 120, y: 100 },
      { x: 120, y: 60 },
      { x: 80, y: 60 },
      { x: 80, y: 100 },
      { x: 0, y: 100 },
    ];
    const f = { ...plain(), footprint: [u], outlines: [u] };
    const plan = planTabs(roomy([{ id: 'u', name: 'u', features: f, size: [200, 100, 8], x: 20, y: 20, rotated: false }]), {});
    const h = plan.get('u')!;
    expect(h.how).toBe('placed');
    // Min # 3: two below, one above; only on the bit's path along the part's outer edges.
    const below = h.tabs.filter(t => t.y < 20),
      above = h.tabs.filter(t => t.y > 120);
    expect([below.length, above.length]).toEqual([2, 1]);
    expect(h.tabs.every(t => t.x >= 20 + 10 && t.x <= 220 - 10)).toBe(true);
    expect(h.tabs.some(t => t.x > 100 && t.x < 140 && t.y < 125)).toBe(false);
  });

  it("tabs the user placed: used instead of picked ones, on the bit's path, in the part frame however it is turned", () => {
    const part = { id: 'p', name: 'p', features: plain(), size: [200, 100, 8] as [number, number, number], x: 20, y: 20, rotated: false };
    // Part frame: one a little inside the bottom edge, one a little outside the right one.
    const tabsAt = [
      { x: 60, y: 3 },
      { x: 205, y: 50 },
    ];
    const h = planTabs(roomy([{ ...part, tabsAt }]), {}).get('p')!;
    expect(h).toMatchObject({ how: 'placed', moved: true });
    expect(h.tabs).toHaveLength(2);
    // On the path, a bit radius outside the outline.
    expect(h.tabs[0]!.x).toBeCloseTo(80, 0);
    expect(h.tabs[0]!.y).toBeLessThan(20);
    expect(h.tabs[0]!.y).toBeGreaterThan(17);
    expect(h.tabs[1]!.y).toBeCloseTo(70, 0);
    expect(h.tabs[1]!.x).toBeGreaterThan(220);
    // Turned 90°: the same spots on the part, wherever that is on the board.
    const turned = planTabs(roomy([{ ...part, tabsAt, rotated: true }], 240, 260), {}).get('p')!;
    expect(turned.tabs[0]!.y).toBeCloseTo(80, 0);
    expect(turned.tabs[0]!.x).toBeGreaterThan(20 + 100);
    // And the program has them.
    const cam = camBoard(roomy([{ ...part, tabsAt }]), {});
    expect(cam.holding?.find(x => x.id === 'p')).toMatchObject({ how: 'placed', moved: true });
  });

  it('a long strip: two tabs on each long side, not at its tips', () => {
    const strip = rect(0, 0, 1200, 50);
    const f = { ...plain(), footprint: [strip], outlines: [strip] };
    const h = planTabs(roomy([{ id: 's', name: 's', features: f, size: [1200, 50, 8], x: 20, y: 20, rotated: false }], 1240, 90), {}).get(
      's'
    )!;
    expect(h.tabs).toHaveLength(4);
    expect(h.tabs.filter(t => t.y < 20)).toHaveLength(2);
    // Spread out: the quarter points, far from the ends.
    const xs = h.tabs.map(t => Math.round(t.x - 20)).sort((a, b) => a - b);
    for (const x of xs) expect(x > 200 && x < 1000).toBe(true);
  });

  it('a hooked part: tabs on its long free edge, not the hook, and its centre of mass inside them', () => {
    // A side panel with a hook (the kinderregal 20 mm sides): body 500 x 100 on top, a 30 mm finger along the bottom
    // right, a 50 mm slot between them. The long free edge (y 80, x 0..280) is set back from the hull: the finger sticks
    // out past it.
    const hook = [
      { x: 0, y: 80 },
      { x: 280, y: 80 },
      { x: 280, y: 80 },
      { x: 440, y: 80 },
      { x: 440, y: 30 },
      { x: 280, y: 30 },
      { x: 280, y: 0 },
      { x: 500, y: 0 },
      { x: 500, y: 180 },
      { x: 0, y: 180 },
    ].filter((p, i, a) => !i || p.x !== a[i - 1]!.x || p.y !== a[i - 1]!.y);
    const f = { ...plain(), footprint: [hook], outlines: [hook] };
    const part = { id: 'h', name: 'h', features: f, size: [500, 180, 8] as [number, number, number], x: 40, y: 40, rotated: false };
    const held = planTabs(roomy([part], 580, 260), {}).get('h')!;
    expect(held.how).toBe('placed');
    const tabs = held.tabs.map(t => ({ x: t.x - 40, y: t.y - 40 }));
    expect(tabs).toHaveLength(4);
    // Two on top, two below: none on the thin finger (x 280..440 along its bottom, or by its root) or in the slot.
    expect(tabs.filter(t => t.y > 170)).toHaveLength(2);
    for (const t of tabs.filter(t => t.y < 170)) {
      expect(t.x < 280 || t.x > 450).toBe(true);
      expect(t.y < 30 || t.y > 75).toBe(true);
    }
    // The part's centre of mass (about x 230, y 110) lies inside the tabs, with at least one on the free edge.
    expect(tabs.some(t => Math.abs(t.y - 80) < 5 && t.x < 280)).toBe(true);
  });

  it('Min # is a target: short edges take what fits, the other sides the rest; fewer than asked is said, not dropped', () => {
    const small = rect(0, 0, 30, 20);
    const f = { ...plain(), footprint: [small], outlines: [small] };
    const part = { id: 's', name: 's', features: f, size: [30, 20, 8] as [number, number, number], x: 30, y: 30, rotated: false };
    const at = (minCount: number) => planTabs({ ...roomy([part], 90, 80), tabs: { ...DEFAULT_TABS, minCount } }, {}).get('s')!;
    const counts = [2, 3, 4, 5, 6, 8].map(n => at(n).tabs.length);
    // Never fewer for a higher Min #, never none.
    for (let i = 1; i < counts.length; i++) expect(counts[i]).toBeGreaterThanOrEqual(counts[i - 1]!);
    expect(Math.min(...counts)).toBeGreaterThanOrEqual(2);
    const many = at(8);
    expect(many.how).toBe('placed');
    // Beyond what the long sides take: the ends get some too.
    expect(many.tabs.some(t => t.x < 30 || t.x > 60)).toBe(true);
    expect(many.tabs.length).toBeLessThan(8);
    expect(many.wanted).toBe(8);
    expect(at(2).wanted).toBeUndefined();
  });

  it('all-4-sides finger-jointed panel: falls back to outer finger-tip flats and passes physical hold checks', () => {
    // 132 x 84 panel with 12 mm fingers and 12 mm slots (depth 8 mm) spanning all 4 edges: no flat reaches 20 mm.
    const fingerLoop = (w: number, h: number, finger: number, slot: number, depth: number) => {
      const pts: { x: number; y: number }[] = [];
      const push = (x: number, y: number) => pts.push({ x, y });
      // Bottom (left -> right): corners start recessed, alternating fingers sticking out to y = 0.
      push(depth, depth);
      for (let x = depth; x + slot + finger <= w - depth + 1e-6; ) {
        const x1 = x + slot;
        const x2 = x1 + finger;
        push(x1, depth);
        push(x1, 0);
        push(x2, 0);
        push(x2, depth);
        x = x2;
      }
      push(w - depth, depth);
      // Right (bottom -> top)
      for (let y = depth; y + slot + finger <= h - depth + 1e-6; ) {
        const y1 = y + slot;
        const y2 = y1 + finger;
        push(w - depth, y1);
        push(w, y1);
        push(w, y2);
        push(w - depth, y2);
        y = y2;
      }
      push(w - depth, h - depth);
      // Top (right -> left)
      for (let x = w - depth; x - slot - finger >= depth - 1e-6; ) {
        const x1 = x - slot;
        const x2 = x1 - finger;
        push(x1, h - depth);
        push(x1, h);
        push(x2, h);
        push(x2, h - depth);
        x = x2;
      }
      push(depth, h - depth);
      // Left (top -> bottom)
      for (let y = h - depth; y - slot - finger >= depth - 1e-6; ) {
        const y1 = y - slot;
        const y2 = y1 - finger;
        push(depth, y1);
        push(0, y1);
        push(0, y2);
        push(depth, y2);
        y = y2;
      }
      return pts;
    };

    for (const [label, w, h, finger, slot, depth] of [
      ['12mm fingers', 124, 100, 12, 12, 8],
      ['7mm fingers', 100, 86, 7, 7, 6],
    ] as const) {
      const outline = fingerLoop(w, h, finger, slot, depth);
      const f = { ...plain(), footprint: [outline], outlines: [outline] };
      const part = { id: label, name: label, features: f, size: [w, h, 8] as [number, number, number], x: 20, y: 20, rotated: false };
      const b = roomy([part], w + 40, h + 40);
      const held = planTabs(b, {}).get(label)!;
      expect(held.how, label).toBe('placed');
      expect(held.tabs.length, label).toBeGreaterThanOrEqual(2);
      // Placed on outer finger tips (outside the recessed slot floor), never inside a finger-joint slot.
      for (const t of held.tabs) {
        const localX = t.x - 20,
          localY = t.y - 20;
        const onOuterTip = localY < 0 || localY > h || localX < 0 || localX > w;
        expect(onOuterTip, `${label} tab (${localX}, ${localY})`).toBe(true);
      }
      const cam = camBoard(b, {});
      expect(
        holdCheck(cam, b).every(c => c.ok && c.anchored === c.tabs.length),
        label
      ).toBe(true);
    }
  });

  it('small locking key (~28x18mm): places tabs on opposite edges and passes hold checks, unless margins are unheld', () => {
    const key = rect(0, 0, 28, 18);
    const f = { ...plain(), footprint: [key], outlines: [key] };
    const part = { id: 'key', name: 'key', features: f, size: [28, 18, 8] as [number, number, number], x: 20, y: 20, rotated: false };
    const b = roomy([part], 68, 58);
    const held = planTabs(b, {}).get('key')!;
    expect(held.how).toBe('placed');
    expect(held.tabs.length).toBeGreaterThanOrEqual(2);
    const cam = camBoard(b, {});
    expect(holdCheck(cam, b).every(c => c.ok && c.anchored === c.tabs.length)).toBe(true);

    // Notched 28x18mm locking key (6mm notch in middle of long edges leaves 11mm flats).
    const notchedKey = [
      { x: 0, y: 0 },
      { x: 11, y: 0 },
      { x: 11, y: 4 },
      { x: 17, y: 4 },
      { x: 17, y: 0 },
      { x: 28, y: 0 },
      { x: 28, y: 18 },
      { x: 17, y: 18 },
      { x: 17, y: 14 },
      { x: 11, y: 14 },
      { x: 11, y: 18 },
      { x: 0, y: 18 },
    ];
    const nf = { ...plain(), footprint: [notchedKey], outlines: [notchedKey] };
    const nPart = { id: 'nkey', name: 'nkey', features: nf, size: [28, 18, 8] as [number, number, number], x: 20, y: 20, rotated: false };
    const nb = roomy([nPart], 68, 58);
    const nHeld = planTabs(nb, {}).get('nkey')!;
    expect(nHeld.how).toBe('placed');
    expect(nHeld.tabs.length).toBeGreaterThanOrEqual(2);
    expect(holdCheck(camBoard(nb, {}), nb).every(c => c.ok && c.anchored === c.tabs.length)).toBe(true);

    // Tight corner margins (5.2mm on left and bottom) still leave the key unheld.
    const tightKey = roomy([{ ...part, x: 5.2, y: 5.2 }], 68, 58);
    expect(planTabs(tightKey, {}).get('key')!.how).toBe('unheld');
  });

  it('held on one side only is not held', () => {
    // Against the lower left corner (5.2 mm margins hold nothing), free stock only to the right and above.
    const b = roomy([{ id: 'a', name: 'a', features: plain(), size: [200, 100, 8], x: 5.2, y: 5.2, rotated: false }], 400, 300);
    expect(planTabs(b, {}).get('a')!.how).toBe('unheld');
  });

  it('a part with no spot that holds is cut without tabs, and says so', () => {
    expect([...planTabs(tight(), {}).values()].map(h => h.how)).toEqual(['unheld', 'unheld']);
    const bare = camBoard(tight(), {});
    // No tab bumps: the last pass is at one depth all the way round.
    for (const o of bare.operations.filter(o => o.feature === 'outline')) {
      const zs = o.passes.at(-1)!.pts.map(q => q[2]);
      expect(Math.max(...zs) - Math.min(...zs)).toBeLessThan(1e-6);
    }
  });

  describe('through-hole wall thickness guard', () => {
    it('avoids a thin 6mm rim beside an off-center through-hole when sturdy walls exist', () => {
      // 200x220 outer plate (h > w so ['left', 'right'] is preferred by length unless left is thin).
      // T-shaped through-hole leaves a 6mm rim along the entire straight span of -X (y=10..210)
      // while keeping >= 60mm solid walls on +X, -Y (x=70..200), and +Y (x=70..200).
      const outer = rect(0, 0, 200, 220);
      const hole = [
        { x: 6, y: 10 },
        { x: 70, y: 10 },
        { x: 70, y: 60 },
        { x: 130, y: 60 },
        { x: 130, y: 160 },
        { x: 70, y: 160 },
        { x: 70, y: 210 },
        { x: 6, y: 210 },
      ];
      const f: PartFeatures = { ...plain(), footprint: [outer, [...hole].reverse()], outlines: [outer], throughHoles: [hole] };
      const b = roomy([{ id: 'frame', name: 'frame', features: f, size: [200, 220, 8], x: 20, y: 20, rotated: false }], 240, 260);
      const h = planTabs(b, {}).get('frame')!;
      expect(h.how).toBe('placed');
      expect(h.tabs.length).toBeGreaterThanOrEqual(2);
      // No tab should land on the 6mm thin left rim (x ≈ 20 - r).
      expect(h.tabs.every(t => t.x > 25)).toBe(true);
      const cam = camBoard(b, {});
      expect(holdCheck(cam, b).every(c => c.ok && c.anchored === c.tabs.length)).toBe(true);
    });

    it('falls back to placing valid tabs when all walls around a through-hole are uniformly thin', () => {
      const outer = rect(0, 0, 120, 120);
      const hole = rect(8, 8, 112, 112);
      const f: PartFeatures = { ...plain(), footprint: [outer, [...hole].reverse()], outlines: [outer], throughHoles: [hole] };
      const b = roomy([{ id: 'narrow', name: 'narrow', features: f, size: [120, 120, 8], x: 20, y: 20, rotated: false }], 160, 160);
      const h = planTabs(b, {}).get('narrow')!;
      expect(h.how).toBe('placed');
      expect(h.tabs.length).toBeGreaterThanOrEqual(2);
      const cam = camBoard(b, {});
      expect(holdCheck(cam, b).every(c => c.ok && c.anchored === c.tabs.length)).toBe(true);
    });

    it('prefers sturdy curved walls over a thin straight rim beside a through-hole in curved fallback', () => {
      // Circle R=260 at (260, 260) sliced flat at y=52 (104..416): w=520 > h=468 so ['bottom', 'top'] sorts first,
      // straight candidates exist ONLY on 'bottom', and the through-hole leaves a 6mm bottom rim vs >=100mm walls elsewhere.
      const startDeg = (Math.asin(-0.8) * 180) / Math.PI;
      const endDeg = 180 - startDeg;
      const outer: { x: number; y: number }[] = [];
      for (let d = startDeg; d <= endDeg + 1e-6; d += 3) {
        const rad = (d * Math.PI) / 180;
        outer.push({ x: 260 + 260 * Math.cos(rad), y: 260 + 260 * Math.sin(rad) });
      }
      const hole = rect(95, 58, 425, 220);
      const f: PartFeatures = { ...plain(), footprint: [outer, [...hole].reverse()], outlines: [outer], throughHoles: [hole] };
      const b = roomy([{ id: 'arch', name: 'arch', features: f, size: [520, 468, 8], x: 20, y: 20, rotated: false }], 560, 560);
      const h = planTabs(b, {}).get('arch')!;
      expect(h.how).toBe('placed');
      expect(h.tabs.length).toBeGreaterThanOrEqual(2);
      // Avoids the 6mm bottom rim (board y ≈ 20 + 52 - r ≈ 70.4).
      expect(h.tabs.every(t => t.y > 100)).toBe(true);
      const cam = camBoard(b, {});
      expect(holdCheck(cam, b).every(c => c.ok && c.anchored === c.tabs.length)).toBe(true);
    });

    it('measures true wall thickness on R=80mm arch and R=50mm stadium convex curves against a 5-6mm thin straight rim', () => {
      // R=80mm arch sliced flat at y=16 (x=32..128): sagitta at ±15mm is ~1.4mm (>0.5mm),
      // so tangent ray-casting would misclassify the R=80mm curve as <0mm thick.
      const startDeg = (Math.asin(-0.8) * 180) / Math.PI;
      const endDeg = 180 - startDeg;
      const archOuter: { x: number; y: number }[] = [];
      for (let d = startDeg; d <= endDeg + 1e-6; d += 3) {
        const rad = (d * Math.PI) / 180;
        archOuter.push({ x: 80 + 80 * Math.cos(rad), y: 80 + 80 * Math.sin(rad) });
      }
      const archHole = rect(36, 22, 124, 65);
      const fArch: PartFeatures = {
        ...plain(),
        footprint: [archOuter, [...archHole].reverse()],
        outlines: [archOuter],
        throughHoles: [archHole],
      };
      const bArch = roomy([{ id: 'arch80', name: 'arch80', features: fArch, size: [160, 144, 8], x: 20, y: 20, rotated: false }], 200, 200);
      const hArch = planTabs(bArch, {}).get('arch80')!;
      expect(hArch.how).toBe('placed');
      expect(hArch.tabs.length).toBeGreaterThanOrEqual(2);
      // Avoids the 6mm bottom rim (board y ≈ 20 + 16 - r ≈ 34.4).
      expect(hArch.tabs.every(t => t.y > 50)).toBe(true);
      expect(holdCheck(camBoard(bArch, {}), bArch).every(c => c.ok && c.anchored === c.tabs.length)).toBe(true);

      // R=50mm stadium-end part with straight bottom (5mm thin rim next to hole) and curved R=50 ends + gentle domed top.
      const stadiumOuter: { x: number; y: number }[] = [
        { x: 50, y: 0 },
        { x: 130, y: 0 },
      ];
      for (let d = -90; d <= 90; d += 3) {
        const rad = (d * Math.PI) / 180;
        stadiumOuter.push({ x: 130 + 50 * Math.cos(rad), y: 50 + 50 * Math.sin(rad) });
      }
      for (let d = 67.38; d <= 112.62; d += 1.5) {
        const rad = (d * Math.PI) / 180;
        stadiumOuter.push({ x: 90 + 104 * Math.cos(rad), y: 4 + 104 * Math.sin(rad) });
      }
      for (let d = 90; d <= 270; d += 3) {
        const rad = (d * Math.PI) / 180;
        stadiumOuter.push({ x: 50 + 50 * Math.cos(rad), y: 50 + 50 * Math.sin(rad) });
      }
      const stadiumHole = rect(46, 5, 134, 48);
      const fStadium: PartFeatures = {
        ...plain(),
        footprint: [stadiumOuter, [...stadiumHole].reverse()],
        outlines: [stadiumOuter],
        throughHoles: [stadiumHole],
      };
      const bStadium = roomy(
        [{ id: 'stadium50', name: 'stadium50', features: fStadium, size: [180, 108, 8], x: 20, y: 20, rotated: false }],
        220,
        150
      );
      const hStadium = planTabs(bStadium, {}).get('stadium50')!;
      expect(hStadium.how).toBe('placed');
      expect(hStadium.tabs.length).toBeGreaterThanOrEqual(2);
      // Avoids the 5mm bottom rim (board y ≈ 20 - r ≈ 18.4).
      expect(hStadium.tabs.every(t => t.y > 30)).toBe(true);
      expect(holdCheck(camBoard(bStadium, {}), bStadium).every(c => c.ok && c.anchored === c.tabs.length)).toBe(true);
    });

    it('holds a R=34mm finely tessellated knob on sturdy curved walls with tight neighbor stock', () => {
      // Mirrors small knob parts (~67mm diameter, R=34mm) where sagitta at ±15mm exceeds 3mm.
      const knobOuter = Array.from({ length: 72 }, (_, i) => {
        const rad = (i * 5 * Math.PI) / 180;
        return { x: 34 + 34 * Math.cos(rad), y: 34 + 34 * Math.sin(rad) };
      });
      const fKnob: PartFeatures = { ...plain(), footprint: [knobOuter], outlines: [knobOuter] };
      const bKnob = roomy([{ id: 'knob', name: 'knob', features: fKnob, size: [68, 68, 8], x: 7, y: 7, rotated: false }], 82, 82);
      const hKnob = planTabs(bKnob, {}).get('knob')!;
      expect(hKnob.how).toBe('placed');
      expect(hKnob.tabs.length).toBeGreaterThanOrEqual(2);
      expect(holdCheck(camBoard(bKnob, {}), bKnob).every(c => c.ok && c.anchored === c.tabs.length)).toBe(true);
    });

    it('accounts for per-hole tool radius and catches near-edge holes within 0.5mm of the outline path', () => {
      // Outline bit 0.4mm (r=0.2), hole fits 0.4mm bit (rHole=0.2) with a 0.05mm left wall (ray t = 0.45mm <= 0.5mm).
      const tinyTool = { number: 1, name: '0.4mm', diameter: 0.4 };
      const outer = rect(0, 0, 100, 120);
      const nearHole = [
        { x: 0.05, y: 5 },
        { x: 20, y: 5 },
        { x: 20, y: 40 },
        { x: 60, y: 40 },
        { x: 60, y: 80 },
        { x: 20, y: 80 },
        { x: 20, y: 115 },
        { x: 0.05, y: 115 },
      ];
      const fNear: PartFeatures = { ...plain(), footprint: [outer, [...nearHole].reverse()], outlines: [outer], throughHoles: [nearHole] };
      const bNear = roomy([{ id: 'near', name: 'near', features: fNear, size: [100, 120, 8], x: 20, y: 20, rotated: false }], 140, 160);
      const hNear = planTabs(bNear, { tools: [tinyTool] }).get('near')!;
      expect(hNear.how).toBe('placed');
      expect(hNear.tabs.every(t => t.x > 25)).toBe(true);

      // Multi-tool board: outline uses 6mm (r=3) and 4mm-wide slot hole uses 2mm (rHole=1) leaving a 6mm left wall.
      const bigTool = { number: 1, name: '6mm', diameter: 6 };
      const smallTool = { number: 2, name: '2mm', diameter: 2 };
      const narrowHole = rect(6, 5, 10, 115);
      const fMulti: PartFeatures = {
        ...plain(),
        footprint: [outer, [...narrowHole].reverse()],
        outlines: [outer],
        throughHoles: [narrowHole],
      };
      const bMulti = roomy([{ id: 'multi', name: 'multi', features: fMulti, size: [100, 120, 8], x: 20, y: 20, rotated: false }], 140, 160);
      const hMulti = planTabs(bMulti, { tools: [bigTool, smallTool] }).get('multi')!;
      expect(hMulti.how).toBe('placed');
      expect(hMulti.tabs.every(t => t.x > 25)).toBe(true);
    });
  });

  it('the bottom skin hold-down: every part keeps a skin, no tabs, freed at the machine', () => {
    const cam = camBoard(
      {
        ...roomy([{ id: 'a', name: 'a', features: plain(), size: [200, 100, 8], x: 20, y: 20, rotated: false }]),
        holdDown: 'skin',
        skin: 0.8,
      },
      {}
    );
    expect(cam.holding?.map(h => h.how)).toEqual(['skin']);
    const outline = cam.operations.find(o => o.feature === 'outline')!;
    // No tab: the last pass stays at the skin all the way round.
    expect(outline.passes.at(-1)!.pts.every(q => Math.abs(q[2] - 0.8) < 1e-6)).toBe(true);
    expect(freePartsProgram(cam, { feed: 900, plungeFeed: 480, finalZ: -0.3 }).parts.map(p => p.name)).toEqual(['a']);
  });

  it('frees skin parts one at a time: cut through, bit up, spindle off, pause; spindle on again before the next', () => {
    const cam = camBoard(tight({ holdDown: 'skin' }), {});
    const free = freePartsProgram(cam, { feed: 900, plungeFeed: 480, finalZ: -0.3 });
    expect(free.parts.map(p => p.name)).toEqual(['a', 'b']);
    // One lap round each part, once through the skin.
    expect(free.cam.operations.map(o => o.passes.length)).toEqual([1, 1]);
    const gcode = toGcode(free.cam);
    const lines = gcode.trim().split('\n');
    const pauses = lines.flatMap((l, i) => (l.startsWith('M0 (MSG Take out') ? [i] : []));
    expect(pauses).toHaveLength(2);
    for (const i of pauses) {
      // Spindle off right before the marker, the bit at safe height (Z13 = stock top 8 + 5).
      expect(lines[i - 2]).toBe('M5');
      expect(lines[i - 3]).toMatch(/Z13$/);
    }
    // Each pause names the part to take out and the one freed after Resume: that's the one to hold down.
    expect(pauses.map(i => lines[i - 1])).toEqual([
      '(CAMNC PAUSE take-out; n=1/2; part=a; next=b)',
      '(CAMNC PAUSE take-out; n=2/2; part=b)',
    ]);
    // Between the pause and the next cut: spindle on and a dwell first, no XY move while paused.
    const after = lines.slice(pauses[0]! + 1, pauses[0]! + 3);
    expect(after).toEqual(['M3 S15000', 'G4 P3']);
    expect(lines.slice(pauses[0]! + 1, pauses[0]! + 3).some(l => /[XY]-?\d/.test(l))).toBe(false);
    expect(checkGcodeSafety(gcode, { stockTop: 8, size: [210.4, 218.4], minZ: -0.3, toolRadius: 3.175 / 2 })).toEqual([]);
  });
});
