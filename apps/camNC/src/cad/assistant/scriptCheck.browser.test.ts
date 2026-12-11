import { describe, expect, it } from 'vitest';
import { createCadDocument } from '@wbcnc/cad';
import { editCad } from '../../../../../packages/cad-script/src/edit';
import bracket from '../../../../../packages/cad-script/examples/bracket.cad';
import tray from '../../../../../packages/cad-script/examples/tray.cad';
import { cupboard } from '../../../../../packages/cad-script/examples/cupboard.cad';
import cupboardSource from '../../../../../packages/cad-script/examples/cupboard.cad.ts?raw';
import { sandboxFrameHtml } from './sandboxFrame';
import { checkScriptInBrowser } from './scriptCheck';

const source = `d=>{const part=d.newPart('Panel',{thickness:18});part.profile.rect({at:[0,0],w:100,h:80});part.expect({size:[100,80],freedom:0});}`;

describe('isolated browser design checks', () => {
  it('checks mortise corners with the cutter the assistant names', async () => {
    const mortise = (relief: string) =>
      `d=>{const seat=d.newPart('Seat',{thickness:18});seat.profile.rect({at:[0,0],w:200,h:200});seat.drawOn('top');const tenon=d.newPart('Tenon',{thickness:18});tenon.profile.rect({at:[80,91],w:40,h:18});tenon.drawOn('top',{offset:'9mm'});d.subtract(seat,{with:tenon,clearance:'0.2mm'${relief}});}`;
    const unreached = async (relief: string) =>
      (await checkScriptInBrowser(createCadDocument(), mortise(relief), { bit: 6 })).report.warnings.filter(
        warning => warning.code === 'corner-unreachable'
      );
    const warnings = await unreached('');
    expect(warnings).toEqual([expect.objectContaining({ part: 'Seat', message: expect.stringContaining('⌀6 bit') })]);
    expect(warnings.at(0)?.message).toContain('opening Tenon cuts in Seat');
    expect(await unreached(',cornerRelief:{dogbone:6}')).toEqual([]);
  }, 60_000);

  it.each([
    ['bracket', bracket],
    ['tray', tray],
  ] as const)(
    'matches the command-line API report for %s',
    async (_name, script) => {
      const start = createCadDocument();
      const expected = await editCad(start, script);
      const actual = await checkScriptInBrowser(start, script.toString());
      const sizes = (result: typeof expected) =>
        result.report.parts.map(part => ({
          name: part.name,
          thickness: part.thickness,
          outline: part.outline,
          holes: part.holes,
          notches: part.notches,
          cam: part.cam,
          toolpaths: part.toolpaths,
          cuts: part.cuts.map(({ ref: _ref, ...cut }) => cut),
          sketches: part.sketches.map(sketch => ({
            freedom: sketch.freedom,
            status: sketch.status,
            constraints: sketch.constraints,
            entities: sketch.entities.map(({ ref: _ref, ...entity }) => {
              const { ends: _ends, ...rest } = entity as typeof entity & { ends?: string[] };
              return rest;
            }),
          })),
        }));
      expect(actual.scriptError).toBeUndefined();
      expect(actual.ok).toBe(expected.ok);
      expect(sizes(actual)).toEqual(sizes(expected));
      expect(actual.report.errors).toEqual(expected.report.errors);
      // The app adds its own advice on top: these examples size their boards with plain numbers, not variables.
      const scripted = actual.report.warnings.filter(warning => !warning.code.startsWith('fixed-'));
      expect(scripted).toEqual(expected.report.warnings);
      expect(actual.report.warnings.map(warning => warning.code)).toContain('fixed-thickness');
    },
    45_000
  );
  it('imports the furniture patterns, whose measured construction checks pass', async () => {
    const result = await checkScriptInBrowser(
      createCadDocument(),
      `import { design, frameStool, panelChair } from '@wbcnc/cad-script';\nexport default design(d => { if (typeof panelChair !== 'function') throw new Error('Missing panelChair'); frameStool()(d); });`,
      // The assistant's geometry lane, as the Dock checks: construction checks run without planning toolpaths.
      // Full panelChair construction is covered in Node (@wbcnc/cad-script); here we verify sandbox pattern imports + construction check.
      { toolpaths: false, timeoutMs: 60_000 }
    );
    expect(result.scriptError).toBeUndefined();
    expect(result.report.errors).toEqual([]);
    expect(result.document.constructions?.map(plan => plan.recipe)).toEqual(['frame-stool-glued-v1']);
  }, 120_000);

  it('checks the literal cupboard example returned by the assistant tool', async () => {
    const result = await checkScriptInBrowser(createCadDocument(), cupboardSource, { toolpaths: false });
    expect(result.scriptError).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.document.folders).toHaveLength(1);
  }, 45_000);
  it('matches the cupboard factory report', async () => {
    const start = createCadDocument();
    const expected = await editCad(start, cupboard(), { toolpaths: false });
    const actual = await checkScriptInBrowser(start, `(${cupboard.toString()})()`, { toolpaths: false });
    expect(actual.scriptError).toBeUndefined();
    expect(actual.ok).toBe(true);
    expect(actual.report.parts.map(part => ({ name: part.name, size: part.outline?.size, cuts: part.cuts.length, cam: part.cam }))).toEqual(
      expected.report.parts.map(part => ({ name: part.name, size: part.outline?.size, cuts: part.cuts.length, cam: part.cam }))
    );
  }, 45_000);
  it('enforces CSP and opaque-origin storage even without API overrides', async () => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.srcdoc = sandboxFrameHtml;
    frame.hidden = true;
    const channel = new MessageChannel();
    const runtime = `self.addEventListener('message',async event=>{
      const port=event.ports[0];
      const violation=new Promise(resolve=>self.addEventListener('securitypolicyviolation',event=>resolve(event.effectiveDirective),{once:true}));
      let network=false,storage=false;
      try{await fetch('https://example.com/cad-sandbox-test');}catch{network=true;}
      try{indexedDB.open('app-credentials');}catch(error){storage=error.name === 'SecurityError';}
      port.postMessage({network,storage,directive:await violation,parentType:typeof parent});
    });`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('The sandbox did not report a CSP violation.')), 8000);
        channel.port1.onmessage = event => {
          if (event.data.type === 'ready') channel.port1.postMessage({ type: 'check', runtime, document: {}, source: '' });
          if (event.data.type === 'result') resolve(event.data.result);
          if (event.data.type === 'failed') reject(new Error(event.data.message));
        };
        frame.onload = () => frame.contentWindow!.postMessage({ type: 'connect' }, '*', [channel.port2]);
        document.body.append(frame);
      });
      expect(result).toEqual({ network: true, storage: true, directive: 'connect-src', parentType: 'undefined' });
    } finally {
      if (timer) clearTimeout(timer);
      channel.port1.close();
      frame.remove();
    }
  }, 10_000);
  it('ignores forged global worker replies', async () => {
    const result = await checkScriptInBrowser(
      createCadDocument(),
      `d=>{postMessage({ok:true,report:{ok:true},document:{parts:[{name:'Forged'}]}});}`,
      { toolpaths: false }
    );
    expect(result.ok).toBe(false);
    expect(result.document.parts).toEqual([]);
    expect(result.report.errors.some(error => error.code === 'no-parts')).toBe(true);
  }, 45_000);
  it('cannot read or navigate the parent window', async () => {
    const result = await checkScriptInBrowser(createCadDocument(), `d=>{parent.location.href='https://example.com/escape';}`, {
      toolpaths: false,
    });
    expect(result.ok).toBe(false);
    expect(result.scriptError).toContain('parent is not defined');
  }, 45_000);

  it('checks an ordinary design under cross-origin isolation', async () => {
    expect(crossOriginIsolated).toBe(true);
    const start = createCadDocument('Sandbox');
    const result = await checkScriptInBrowser(start, source, { toolpaths: false });
    expect(result.scriptError).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.document.id).toBe(start.id);
    expect(start.parts).toEqual([]);
    expect(result.report.parts[0]).toMatchObject({ name: 'Panel', outline: { size: [100, 80] } });
  }, 45_000);
  it('runs native script modules while CSP blocks JavaScript string evaluation', async () => {
    const result = await checkScriptInBrowser(
      createCadDocument(),
      `d=>{
      let blocked=false;
      try{new Function('return 42')();}catch(error){blocked=error.name==='EvalError';}
      if(!blocked)throw new Error('String evaluation must stay disabled.');
      (${source})(d);
    }`,
      { toolpaths: false }
    );
    expect(result.scriptError).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.report.parts[0]).toMatchObject({ name: 'Panel', outline: { size: [100, 80] } });
  }, 45_000);
  it('refuses network and storage globals', async () => {
    const start = createCadDocument();
    const result = await checkScriptInBrowser(
      start,
      `d=>{
        for (const name of ['localStorage', 'indexedDB', 'WebSocket']) {
          let blocked = false;
          try { globalThis[name]; } catch (error) { blocked = String(error?.message ?? '').includes(name); }
          if (!blocked) throw new Error(name + ' was not blocked');
        }
        globalThis['fetch'];
      }`,
      { toolpaths: false }
    );
    expect(result.ok).toBe(false);
    expect(result.scriptError).toContain('fetch');
    expect(result.document).toEqual(start);
  }, 45_000);
  it('names the failing script line of a plain JavaScript error', async () => {
    const source = `import { design } from '@wbcnc/cad-script';\nexport default design(d => {\n  const part = d.newPart('Panel');\n  const sizes = null;\n  sizes.length;\n});`;
    const result = await checkScriptInBrowser(createCadDocument(), source, { toolpaths: false });
    expect(result.scriptError).toMatch(/TypeError: .*\(script line 5: sizes\.length;\)/);
  }, 45_000);
  it('reports misspelled options with the supported name', async () => {
    const result = await checkScriptInBrowser(createCadDocument(), `d=>{d.newPart('Panel').profile.circle({at:[20,20],radius:5});}`, {
      toolpaths: false,
    });
    expect(result.scriptError).toMatch(/circle has no option radius.*\bd\b/);
  }, 45_000);
  it('terminates an infinite loop without blocking the page', async () => {
    const started = performance.now();
    const result = await checkScriptInBrowser(createCadDocument(), 'd=>{while(true){}}', { timeoutMs: 500 });
    expect(result.ok).toBe(false);
    expect(result.scriptError).toContain('exceeded');
    expect(performance.now() - started).toBeLessThan(5000);
  }, 10_000);
  it('supports sketch entity replacement, filleting, unextruded sketch extrusion, and face-region boss extrusion in the browser sandbox', async () => {
    const start = await editCad(
      createCadDocument('Open'),
      d => {
        const p = d.newPart('Part 1', { thickness: 18 });
        const s = p.profile;
        const top = s.line([0, 100], [100, 100]);
        const bottom = s.line([100, 0], [0, 0]);
        const left = s.line([0, 0], [0, 100]);
        s.place(left.end, [0, 100]);
        s.place(top.end, [100, 100]);
        s.place(bottom.start, [100, 0]);
        s.spline({
          points: [
            [100, 100],
            [120, 50],
            [100, 0],
          ],
        });
      },
      { toolpaths: false }
    );
    const splineId = start.document.parts[0]!.sketch.entities.find(e => e.type === 'spline')!.id;
    const base = structuredClone(start.document);
    base.parts[0]!.sketchName = 'foo';
    base.parts[0]!.extrude = false;

    const result = await checkScriptInBrowser(
      base,
      `d => {
        const s = d.sketch('foo');
        const line = s.replaceWithLine('${splineId}');
        s.fillet([line.start, line.end], 10);
        const p = d.part('foo');
        p.extrude({ thickness: '2cm' });
        const top = p.sketchOn('top');
        top.circle({ at: [50, 50], d: 24 });
        d.extrude(top.regionAt(50, 50), { thickness: 12, addTo: p, name: 'Boss' });
      }`,
      { toolpaths: false }
    );
    expect(result.scriptError).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.document.parts[0]!.extrude).toBeUndefined();
    expect(result.document.parts[0]!.thickness).toBe(20);
    expect(result.document.parts[0]!.sketch.entities.some(e => e.type === 'spline')).toBe(false);
    expect(result.document.parts.find(p => p.name === 'Boss')?.addTo).toBe(result.document.parts[0]!.id);
  }, 45_000);

  it('stops a running worker on user cancellation', async () => {
    const controller = new AbortController();
    const pending = checkScriptInBrowser(createCadDocument(), 'd=>{while(true){}}', { signal: controller.signal });
    controller.abort();
    expect((await pending).scriptError).toContain('stopped');
  });
});
