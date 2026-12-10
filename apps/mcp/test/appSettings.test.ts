import { resolveCutting } from '@wbcnc/cam-settings';
import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  applyAppSettingsPatch,
  buildAppSettingsView,
  kSettingsVersion,
  parseStoredEnvelope,
  type SuperjsonEnvelope,
} from '../src/appSettings';
import { BRIDGE_KEEPALIVE_PONG } from '../src/bridge';
import { createHandler } from '../src/index';

function createAuthedHandler() {
  return createHandler({
    auth: {
      async authenticate(request) {
        const authHeader = request.headers.get('Authorization');
        if (!authHeader?.startsWith('Bearer ')) return null;
        return { userId: authHeader.slice('Bearer '.length).trim(), tokenType: 'oauth_token' };
      },
    },
  });
}

async function mcpPost(handler: ReturnType<typeof createHandler>, token: string, payload: unknown) {
  const req = new Request('https://mcp.test/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(payload),
  });
  const res = await handler.fetch!(req as never, env, {} as ExecutionContext);
  expect(res.status).toBe(200);
  const text = await res.text();
  const dataLines = text
    .split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice('data:'.length).trim())
    .filter(Boolean);
  const lastJson = dataLines.length > 0 ? dataLines[dataLines.length - 1]! : text;
  return JSON.parse(lastJson) as {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      tools?: Array<{ name: string }>;
    };
  };
}

async function callTool(handler: ReturnType<typeof createHandler>, token: string, name: string, args: Record<string, unknown> = {}) {
  const rpc = await mcpPost(handler, token, {
    jsonrpc: '2.0',
    id: Math.floor(Math.random() * 100_000),
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const text = rpc.result?.content?.[0]?.text ?? '';
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Plain error string.
  }
  return { isError: Boolean(rpc.result?.isError), text, parsed: parsed as Record<string, any> };
}

async function connectBridgeWs(userId: string) {
  const stub = env.DESIGN_BRIDGE.get(env.DESIGN_BRIDGE.idFromName(userId));
  const ticketRes = await stub.fetch('https://bridge/internal/ticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
  const { ticket } = (await ticketRes.json()) as { ticket: string };

  const wsRes = await SELF.fetch(`https://mcp.test/bridge?ticket=${encodeURIComponent(ticket)}`, {
    headers: { Upgrade: 'websocket', Origin: 'https://run.camnc.app' },
  });
  expect(wsRes.status).toBe(101);
  const ws = wsRes.webSocket!;
  const messages: Record<string, unknown>[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener('message', ev => {
    if (typeof ev.data === 'string' && ev.data !== BRIDGE_KEEPALIVE_PONG) {
      messages.push(JSON.parse(ev.data) as Record<string, unknown>);
      waiters.splice(0).forEach(resolve => resolve());
    }
  });
  ws.accept();
  let cursor = 0;
  const next = async (predicate?: (msg: Record<string, unknown>) => boolean) => {
    for (;;) {
      while (cursor < messages.length) {
        const msg = messages[cursor++]!;
        if (!predicate || predicate(msg)) return msg;
      }
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  return { ws, next };
}

describe('appSettings pure envelope helpers', () => {
  it('preserves untouched camera calibration matrices & meta while updating settings and clearing stale undefined markers', () => {
    const existing: SuperjsonEnvelope = {
      json: {
        state: {
          activeCamId: 'cam.1',
          camSources: {
            'cam.1': {
              name: 'Overhead',
              url: 'http://cam.local',
              maxResolution: [1920, 1080],
              arucoTagSize: 30,
              calibration: {
                calibration_matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                new_camera_matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                distortion_coefficients: [0, 0, 0, 0, 0],
              },
              extrinsics: {
                R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                t: [0, 0, 500],
              },
            },
          },
          machine: null,
          machineBounds: null,
          machinePrefs: { probePlateThickness: 0 },
        },
        version: 3,
      },
      meta: {
        values: {
          'state.camSources.cam\\.1.calibration.calibration_matrix': [['custom', 'Matrix3']],
          'state.camSources.cam\\.1.extrinsics.t': [['custom', 'Vector3']],
          'state.machine': ['undefined'],
        },
      },
    };

    const applied = applyAppSettingsPatch(existing, {
      machine: { host: 'fluidnc.local', variant: 'v4' },
      machineBounds: { xmin: 0, ymin: 0, xmax: 600, ymax: 400 },
      camera: { update: { id: 'cam.1', name: 'Bench Cam', arucoTagSize: 25 } },
    });

    expect(applied.envelope.json.version).toBe(kSettingsVersion);
    expect(applied.envelope.json.state.machine).toEqual({ host: 'fluidnc.local', variant: 'v4' });
    expect(applied.envelope.json.state.machineBounds).toEqual({ min: [0, 0], max: [600, 400] });
    // Legacy v3 probePlateThickness: 0 migrated to null.
    expect((applied.envelope.json.state.machinePrefs as Record<string, unknown>).probePlateThickness).toBeNull();
    // Stale ['undefined'] marker cleared for machine; Box2 custom marker added for machineBounds; camera matrix markers preserved.
    expect(applied.envelope.meta?.values?.['state.machine']).toBeUndefined();
    expect(applied.envelope.meta?.values?.['state.machineBounds']).toEqual([['custom', 'Box2']]);
    expect(applied.envelope.meta?.values?.['state.camSources.cam\\.1.calibration.calibration_matrix']).toEqual([['custom', 'Matrix3']]);
    expect(applied.envelope.meta?.values?.['state.camSources.cam\\.1.extrinsics.t']).toEqual([['custom', 'Vector3']]);

    const view = buildAppSettingsView(applied.envelope, { hasSavedSettings: true, updatedAt: '2026-12-10T00:00:00Z' });
    expect(view.cameras.items).toEqual([{ id: 'cam.1', name: 'Bench Cam', url: 'http://cam.local', arucoTagSize: 25, calibrated: true }]);

    // Clearing machineBounds removes its Box2 superjson meta entry cleanly.
    const cleared = applyAppSettingsPatch(applied.envelope, { machineBounds: null });
    expect(cleared.envelope.json.state.machineBounds).toBeNull();
    expect(cleared.envelope.meta?.values?.['state.machineBounds']).toBeUndefined();
  });

  it('avoids colliding auto-assigned custom bit numbers with built-in bitKey values', () => {
    const applied = applyAppSettingsPatch(parseStoredEnvelope(null), {
      bits: { add: [{ diameter: 3.175, name: '1/8″ flat', fluteLength: 16 }] },
    });
    expect(applied.addedBits[0]!.number).toBe(2);
    expect(applied.addedBits[0]!.bitKey).toBe('2|3.175|1/8″ flat');
  });

  it('validates invalid patches atomically without mutating the input envelope', () => {
    const base = parseStoredEnvelope(null);
    expect(() => applyAppSettingsPatch(base, {})).toThrow(/at least one/i);
    expect(() => applyAppSettingsPatch(base, { machineBounds: { xmin: 100, ymin: 0, xmax: 50, ymax: 100 } })).toThrow(/xmax/);
    expect(() =>
      applyAppSettingsPatch(base, {
        cuttingData: { set: [{ bitKey: 'nonexistent', material: 'oak', values: { feed: 1200 } }] },
      })
    ).toThrow(/Unknown bitKey/);
    expect(() =>
      applyAppSettingsPatch(base, {
        cuttingData: { set: [{ bitKey: '5|3|3 mm flat', material: 'oak', values: { feed: 0 } }] },
      })
    ).toThrow(/cuttingData\.feed/);
    expect(() =>
      applyAppSettingsPatch(base, {
        macros: {
          add: [{ name: 'A', kind: 'gcode', content: '$H' }],
          replace: [{ name: 'B', kind: 'gcode', content: '$H' }],
        },
      })
    ).toThrow(/replace cannot be combined/);
    expect(base.json.state).toEqual({});
  });

  it('rejects prototype keys in camera.update without polluting Object.prototype', () => {
    const base = parseStoredEnvelope(null);
    expect(() =>
      applyAppSettingsPatch(base, {
        camera: { update: { id: '__proto__', name: 'polluted', arucoTagSize: 99 } },
      })
    ).toThrow(/Unknown camera id/);
    expect(() =>
      applyAppSettingsPatch(base, {
        camera: { update: { id: 'constructor', name: 'polluted' } },
      })
    ).toThrow(/Unknown camera id/);
    expect('name' in {}).toBe(false);
    expect('arucoTagSize' in {}).toBe(false);
  });

  it('strips superjson undefined markers in toolLibrary so patching bits never corrupts existing bits into null feeds', () => {
    // Exact superjson shape saved by camNC for a Fusion-imported bit (mergeLibrary sets unset fields to undefined)
    // and a UI-added flat custom bit (shape: undefined).
    const existing: SuperjsonEnvelope = {
      json: {
        state: {
          toolLibrary: {
            bits: [
              {
                id: 'fusion-1',
                source: 'library',
                library: 'Local.json',
                number: 1,
                diameter: 3,
                name: '3mm upcut',
                shape: null,
                feed: null,
                plungeFeed: null,
                stepdown: null,
                stepover: null,
                rpm: null,
                presets: [{ id: 'p1', name: 'Hardwood', feed: null, stepdown: 1.5 }],
              },
            ],
            imports: [],
          },
        },
        version: 4,
      },
      meta: {
        values: {
          'state.toolLibrary.bits.0.shape': ['undefined'],
          'state.toolLibrary.bits.0.feed': ['undefined'],
          'state.toolLibrary.bits.0.plungeFeed': ['undefined'],
          'state.toolLibrary.bits.0.stepdown': ['undefined'],
          'state.toolLibrary.bits.0.stepover': ['undefined'],
          'state.toolLibrary.bits.0.rpm': ['undefined'],
          'state.toolLibrary.bits.0.presets.0.feed': ['undefined'],
        },
      },
    };

    const view = buildAppSettingsView(existing, { hasSavedSettings: true, updatedAt: '2026-12-10T00:00:00Z' });
    expect(view.bits[0]!.shape).toBeUndefined();
    expect(view.bits[0]!.feed).toBeUndefined();
    expect(view.bits[0]!.presets?.[0]?.feed).toBeUndefined();

    const applied = applyAppSettingsPatch(existing, {
      bits: { add: [{ diameter: 4, name: '4 mm flat' }] },
    });
    const savedBits = (applied.envelope.json.state.toolLibrary as { bits: Array<Record<string, unknown>> }).bits;
    expect(savedBits).toHaveLength(2);
    expect('shape' in savedBits[0]!).toBe(false);
    expect('feed' in savedBits[0]!).toBe(false);
    expect('stepdown' in savedBits[0]!).toBe(false);
    expect('rpm' in savedBits[0]!).toBe(false);
    expect('feed' in (savedBits[0]!.presets as Array<Record<string, unknown>>)[0]!).toBe(false);
    // Cutting resolution still falls back to numeric material defaults rather than null.
    const resolved = resolveCutting(savedBits[0]! as never, 'oak', undefined, undefined).values;
    expect(resolved.feed).toBe(1800);
    expect(resolved.stepdown).toBe(1.5);
    expect(resolved.rpm).toBe(15000);
  });

  it('rejects explicit bitKey collisions on add and update, allows @ in known bit names, and preserves < v3 version', () => {
    const base = parseStoredEnvelope(null);
    // Explicit number colliding with built-in 3 mm flat (T5) is rejected so offeredBits() never silently drops it.
    expect(() =>
      applyAppSettingsPatch(base, {
        bits: { add: [{ number: 5, diameter: 3, name: '3 mm flat' }] },
      })
    ).toThrow(/collides with an existing bit/i);

    const added = applyAppSettingsPatch(base, {
      bits: {
        add: [
          { number: 10, diameter: 3, name: '3 mm @ 18k' },
          { number: 11, diameter: 4, name: '4 mm flat' },
        ],
      },
    });
    const secondId = added.addedBits[1]!.id;
    // Updating second bit to collide with built-in or first bit is rejected.
    expect(() =>
      applyAppSettingsPatch(added.envelope, {
        bits: { update: [{ id: secondId, number: 5, diameter: 3, name: '3 mm flat' }] },
      })
    ).toThrow(/collides with an existing bit/i);
    expect(() =>
      applyAppSettingsPatch(added.envelope, {
        bits: { update: [{ id: secondId, number: 10, diameter: 3, name: '3 mm @ 18k' }] },
      })
    ).toThrow(/collides with an existing bit/i);

    // Known bitKey containing '@' works in cuttingData.set; invalid reset field throws even if unset.
    const withCutting = applyAppSettingsPatch(added.envelope, {
      cuttingData: { set: [{ bitKey: '10|3|3 mm @ 18k', material: 'oak', values: { feed: 1700 } }] },
    });
    expect((withCutting.envelope.json.state.cuttingData as Record<string, unknown>)['10|3|3 mm @ 18k@oak']).toEqual({ feed: 1700 });
    expect(() =>
      applyAppSettingsPatch(added.envelope, {
        cuttingData: { reset: [{ bitKey: '10|3|3 mm @ 18k', material: 'oak', fields: ['notAField' as never] }] },
      })
    ).toThrow(/Unknown cuttingData field/);

    // Legacy v2 settings keep version 2 when patching bits so camNC still runs v0/v1/v2 migrations on next load.
    const legacyV2: SuperjsonEnvelope = { json: { state: { fluidncToken: 'old' }, version: 2 } };
    const patchedV2 = applyAppSettingsPatch(legacyV2, { bits: { add: [{ diameter: 3, name: 'my 3 mm' }] } });
    expect(patchedV2.envelope.json.version).toBe(2);
  });
});

describe('MCP app settings tools & DesignBridge live sync', () => {
  it('lists get_app_settings and update_app_settings tools', async () => {
    const handler = createAuthedHandler();
    const list = await mcpPost(handler, 'user-settings-list', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const names = (list.result?.tools ?? []).map(t => t.name);
    expect(names).toContain('get_app_settings');
    expect(names).toContain('update_app_settings');
  });

  it('reads defaults including the built-in 3 mm flat bit, configures bits/cutting/machine settings, and pushes settings_updated to live tabs', async () => {
    const handler = createAuthedHandler();
    const userId = `user-settings-${crypto.randomUUID()}`;
    const otherUserId = `user-settings-other-${crypto.randomUUID()}`;

    // 1. Fresh user sees built-in bits including 3 mm flat and default settings.
    const initial = await callTool(handler, userId, 'get_app_settings');
    expect(initial.isError).toBe(false);
    expect(initial.parsed.hasSavedSettings).toBe(false);
    expect(initial.parsed.builtInBits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ number: 5, diameter: 3, name: '3 mm flat', fluteLength: 12, bitKey: '5|3|3 mm flat', builtIn: true }),
        expect.objectContaining({ number: 1, diameter: 3.175, name: '1/8″ flat', builtIn: true }),
      ])
    );
    expect(initial.parsed.bits).toEqual([]);
    expect(initial.parsed.machinePrefs.spindleSwitch).toBe('hand');

    // Connect a live browser tab to DesignBridge.
    const tab = await connectBridgeWs(userId);
    const otherTab = await connectBridgeWs(otherUserId);

    // 2. Add custom bits, set cutting data on built-in 3 mm flat, set machine bounds, hold hardware, prefs, macros, depth.
    const update1 = await callTool(handler, userId, 'update_app_settings', {
      bits: {
        add: [
          { diameter: 3, name: '3 mm upcut', flutes: 2, fluteLength: 18, stickout: 22, feed: 1600, rpm: 18000 },
          { diameter: 4, shape: 'ball', flutes: 2 },
        ],
      },
      cuttingData: {
        set: [{ bitKey: '5|3|3 mm flat', material: 'plywood', values: { feed: 1500, stepdown: 1.5, wallFinish: 0 } }],
      },
      holdHardware: { clamp: { d: 14, height: 18 }, screw: { d: 8 } },
      machineBounds: { xmin: 0, ymin: 0, xmax: 600, ymax: 400 },
      machine: { host: 'cnc.local', variant: 'v4' },
      machinePrefs: { probePlateThickness: 1.5, spindleSwitch: 'controller', jogFeedXY: 4000 },
      macros: { add: [{ name: 'Home All', kind: 'gcode', content: '$H' }] },
      toolDiameter: 3,
      toolpathOpacity: 0.85,
      depthBlendEnabled: true,
      depthSettings: { frameRateLimit: 2, bgMargin: 15 },
    });

    expect(update1.isError).toBe(false);
    expect(update1.parsed.ok).toBe(true);
    expect(update1.parsed.notifiedTabs).toBe(1);
    expect(update1.parsed.addedBits).toHaveLength(2);
    const customBitId = update1.parsed.addedBits[0].id as string;
    const ballBitId = update1.parsed.addedBits[1].id as string;
    expect(update1.parsed.addedBits[1].name).toBe('4 mm ball end');
    expect(update1.parsed.addedBits[1].shape).toBe('ball');

    // Connected tab receives live settings_updated notification.
    const pushMsg = await tab.next(msg => msg.t === 'settings_updated');
    expect(pushMsg.updatedAt).toBe(update1.parsed.updatedAt);
    expect(typeof pushMsg.summary).toBe('string');

    // 3. Per-user isolation: another user does not see userId's settings.
    const otherView = await callTool(handler, otherUserId, 'get_app_settings', { section: 'bits' });
    expect(otherView.isError).toBe(false);
    expect(otherView.parsed.hasSavedSettings).toBe(false);
    expect(otherView.parsed.bits).toEqual([]);

    // 4. Update custom bit (including clearing stickout with null), set cuttingData by bitId, remove second bit, reset one cutting field.
    const update2 = await callTool(handler, userId, 'update_app_settings', {
      bits: {
        update: [{ id: customBitId, fluteLength: 22, stickout: null }],
        remove: [ballBitId],
      },
      cuttingData: {
        set: [{ bitId: customBitId, material: 'oak', values: { feed: 1400, stepdown: 1.2 } }],
        reset: [{ bitKey: '5|3|3 mm flat', material: 'plywood', fields: ['wallFinish'] }],
      },
    });
    expect(update2.isError).toBe(false);
    expect(update2.parsed.settings.bits).toHaveLength(1);
    expect(update2.parsed.settings.bits[0]).toMatchObject({ id: customBitId, fluteLength: 22 });
    expect(update2.parsed.settings.bits[0].stickout).toBeUndefined();
    expect(update2.parsed.settings.cuttingData['5|3|3 mm flat@plywood']).toEqual({ feed: 1500, stepdown: 1.5 });
    expect(update2.parsed.settings.cuttingData[`${update2.parsed.settings.bits[0].bitKey}@oak`]).toEqual({
      feed: 1400,
      stepdown: 1.2,
    });

    // 5. Verify section-filtered reads and persistence in D1.
    const machineSection = await callTool(handler, userId, 'get_app_settings', { section: 'machine' });
    expect(machineSection.isError).toBe(false);
    expect(machineSection.parsed.machine).toEqual({ host: 'cnc.local', variant: 'v4' });
    expect(machineSection.parsed.machineBounds).toEqual({ xmin: 0, ymin: 0, xmax: 600, ymax: 400 });
    expect(machineSection.parsed.machinePrefs).toMatchObject({
      probePlateThickness: 1.5,
      spindleSwitch: 'controller',
      jogFeedXY: 4000,
      jogStepXY: 10,
    });
    expect(machineSection.parsed.bits).toBeUndefined();

    // 6. Reject unknown bit removal cleanly with isError: true.
    const badRemove = await callTool(handler, userId, 'update_app_settings', {
      bits: { remove: ['does-not-exist'] },
    });
    expect(badRemove.isError).toBe(true);
    expect(badRemove.text).toMatch(/Unknown stored bit id/);

    tab.ws.close(1000, 'done');
    otherTab.ws.close(1000, 'done');
  });
});
