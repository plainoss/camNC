import { useCuttingData } from '@/cam/cuttingData';
import { kDefaultHardware, useHoldHardware } from '@/cam/holdHardware';
import { useToolLibrary } from '@/cam/toolLibrary';
import { setSettingsAuth } from '@/lib/settings-sync/settings-api';
import superjson from 'superjson';
import { Box2, Matrix3, Vector2, Vector3 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelPendingSettingsSave, setServerSettings } from './store-storage';
import { backupCameras, exportSettingsBackup, parseSettingsBackup, restoreSettingsBackup } from './settings-backup';
import { ICamSource, useStore } from './store';

function camera(name: string): ICamSource {
  return {
    name,
    url: 'go2rtc://192.168.1.5:1984?src=cam',
    maxResolution: [1920, 1080],
    calibration: {
      calibration_matrix: new Matrix3().set(1500, 0, 960, 0, 1500, 540, 0, 0, 1),
      new_camera_matrix: new Matrix3().set(1400, 0, 950, 0, 1400, 530, 0, 0, 1),
      distortion_coefficients: [0.1, -0.2, 0, 0, 0.05],
    },
    extrinsics: { R: new Matrix3().identity(), t: new Vector3(1, 2, 3) },
    markerPosInCam: [new Vector2(100, 200)],
    markerPositions: [new Vector3(0, 0, 0)],
  };
}

describe('settings backup', () => {
  beforeEach(() => {
    cancelPendingSettingsSave();
    setSettingsAuth(null);
    useStore.setState({ camSources: {}, activeCamId: null, machine: null, machineBounds: null });
    useToolLibrary.setState({ bits: [], imports: [] });
    useCuttingData.setState({ saved: {} });
    useHoldHardware.setState({ hardware: kDefaultHardware });
  });

  afterEach(() => {
    cancelPendingSettingsSave();
    setSettingsAuth(null);
    vi.restoreAllMocks();
  });

  it('restores cameras with calibration, machine and bounds from an export', () => {
    useStore.setState({
      camSources: { a: camera('Shop cam') },
      activeCamId: 'a',
      machine: { host: 'fluidnc.local' },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(800, 600)),
    });
    const file = exportSettingsBackup();
    useStore.setState({ camSources: {}, activeCamId: null, machine: null, machineBounds: null });

    const backup = parseSettingsBackup(file);
    expect(backup.kind).toBe('settings');
    expect(backupCameras(backup).map(c => c.name)).toEqual(['Shop cam']);
    restoreSettingsBackup(backup);

    const state = useStore.getState();
    expect(state.activeCamId).toBe('a');
    const cam = state.camSources.a!;
    expect(cam.calibration!.calibration_matrix).toBeInstanceOf(Matrix3);
    expect(cam.calibration!.calibration_matrix.elements).toEqual(camera('x').calibration!.calibration_matrix.elements);
    expect(cam.markerPosInCam![0]).toEqual(new Vector2(100, 200));
    expect(state.machine).toEqual({ host: 'fluidnc.local' });
    expect(state.machineBounds!.max.toArray()).toEqual([800, 600]);
  });

  it('rejects files that are not a backup', () => {
    expect(() => parseSettingsBackup('not json')).toThrow('not a camNC settings backup');
    expect(() => parseSettingsBackup(superjson.stringify({ foo: 1 }))).toThrow('not a camNC settings backup');
  });
  // Shaped like files exported by earlier builds (URLs and tokens scrubbed): the saved settings as the browser stores them
  // (`{ state, version }`), where some matrices carry their superjson type and others were written as `{ elements }`.
  const K = [2636.8, 0, 0, 0, 2635.4, 0, 1404.2, 938.3, 1];
  const N = [2344.4, 0, 0, 0, 2410.9, 0, 1425.8, 939.4, 1];
  const R = [0.05, 0.99, -0.03, 0.99, -0.05, 0.01, 0.01, -0.03, -0.99];
  const oldCam = (url: string, calibration_matrix: unknown) => ({
    url,
    name: 'Shop cam',
    dimensions: [2560, 1920],
    maxResolution: [2560, 1920],
    extrinsics: { R, t: [-717.7, -218.4, 1210.7] },
    calibration: { new_camera_matrix: N, calibration_matrix, distortion_coefficients: [-0.37, 0.18, 0.002, -0.002, -0.06] },
    arucoTagSize: 30,
    machineBounds: { min: [3, 3], max: [621, 1241] },
    markerPosInCam: [
      { x: 194.9, y: 567.3 },
      { x: 197.1, y: 625.4 },
    ],
    markerPositions: [
      [0, 0, 0],
      [600, 0, 0],
    ],
    useArucoMarkers: true,
    machineBoundsInCam: [
      [1, 2],
      [3, 4],
    ],
  });
  const typed = (prefix: string, withK: boolean) => ({
    [`${prefix}extrinsics.R`]: [['custom', 'Matrix3']],
    [`${prefix}extrinsics.t`]: [['custom', 'Vector3']],
    [`${prefix}calibration.new_camera_matrix`]: [['custom', 'Matrix3']],
    ...(withK ? { [`${prefix}calibration.calibration_matrix`]: [['custom', 'Matrix3']] } : {}),
    [`${prefix}machineBounds`]: [['custom', 'Box2']],
    [`${prefix}markerPositions.0`]: [['custom', 'Vector3']],
    [`${prefix}markerPositions.1`]: [['custom', 'Vector3']],
  });

  function expectCalibrated(cam: ICamSource) {
    expect(cam.calibration!.calibration_matrix).toBeInstanceOf(Matrix3);
    expect(cam.calibration!.calibration_matrix.elements).toEqual(K);
    expect(cam.calibration!.calibration_matrix.clone().elements).toEqual(K);
    expect(cam.calibration!.new_camera_matrix.elements).toEqual(N);
    expect(cam.extrinsics!.R).toBeInstanceOf(Matrix3);
    expect(cam.extrinsics!.t).toBeInstanceOf(Vector3);
    expect(cam.markerPosInCam![1]).toBeInstanceOf(Vector2);
    expect(cam.markerPosInCam![1]!.toArray()).toEqual([197.1, 625.4]);
    expect(cam.markerPositions![1]!.toArray()).toEqual([600, 0, 0]);
  }

  it('restores the saved settings of an earlier build, with matrices in either form', () => {
    const file = JSON.stringify({
      json: {
        state: {
          toolDiameter: 3.175,
          camSources: { a: oldCam('go2rtc:?host=https%3A%2F%2Fcam&src=cnc', K), b: oldCam('webrtc:?accessToken=x', { elements: K }) },
          activeCamId: 'b',
          machine: { host: '127.0.0.1:8850', variant: 'v3-81' },
          fluidncToken: 'old',
        },
        version: 1,
      },
      meta: { values: { ...typed('state.camSources.a.', true), ...typed('state.camSources.b.', false) } },
    });
    const backup = parseSettingsBackup(file);
    expect(backup.kind).toBe('settings');
    expect(backupCameras(backup)).toHaveLength(2);
    restoreSettingsBackup(backup);

    const state = useStore.getState();
    expect(state.activeCamId).toBe('b');
    expectCalibrated(state.camSources.a!);
    expectCalibrated(state.camSources.b!);
    expect(state.machine).toEqual({ host: '127.0.0.1:8850', variant: 'v3-81' });
    expect(state.machineBounds).toBeInstanceOf(Box2);
    expect(state.machineBounds!.max.toArray()).toEqual([621, 1241]);
    expect('fluidncToken' in state).toBe(false);
  });

  it('adds a single exported camera next to the existing ones', () => {
    useStore.setState({ camSources: { a: camera('Shop cam') }, activeCamId: 'a' });
    const file = JSON.stringify({
      json: oldCam('go2rtc:?host=https%3A%2F%2Fcam&src=cnc', { elements: K }),
      meta: { values: typed('', false) },
    });
    const backup = parseSettingsBackup(file);
    expect(backup.kind).toBe('camera');
    restoreSettingsBackup(backup);

    const state = useStore.getState();
    expect(Object.keys(state.camSources)).toHaveLength(2);
    expect(state.activeCamId).not.toBe('a');
    expectCalibrated(state.camSources[state.activeCamId!]!);
  });

  it('loads synced settings saved with an older version instead of starting from defaults', async () => {
    const serialized = {
      json: {
        state: {
          camSources: { b: oldCam('webrtc:?accessToken=x', { elements: K }) },
          activeCamId: 'b',
          machine: { host: 'fluidnc.local' },
        },
        version: 1,
      },
      meta: { values: typed('state.camSources.b.', false) },
    };
    setServerSettings(serialized);
    try {
      await useStore.persist.rehydrate();
    } finally {
      setServerSettings(null);
    }
    const state = useStore.getState();
    expect(state.activeCamId).toBe('b');
    expectCalibrated(state.camSources.b!);
    expect(state.machineBounds!.max.toArray()).toEqual([621, 1241]);
  });

  it('migrates pre-v4 backup probePlateThickness: 0 to null while preserving explicit v4 0', () => {
    const legacyV3 = superjson.stringify({
      format: 'camnc-settings-backup',
      version: 3,
      settings: { machinePrefs: { ...useStore.getState().machinePrefs, probePlateThickness: 0 } },
    });
    restoreSettingsBackup(parseSettingsBackup(legacyV3));
    expect(useStore.getState().machinePrefs.probePlateThickness).toBeNull();

    useStore.getState().setMachinePrefs({ probePlateThickness: 0 });
    const v4Export = exportSettingsBackup();
    useStore.getState().setMachinePrefs({ probePlateThickness: 19 });
    restoreSettingsBackup(parseSettingsBackup(v4Export));
    expect(useStore.getState().machinePrefs.probePlateThickness).toBe(0);
  });

  it('exports and restores toolLibrary, cuttingData, and holdHardware while keeping legacy backups readable', () => {
    useToolLibrary.setState({
      bits: [{ id: 'custom-1', source: 'custom', number: 12, diameter: 4, name: '4 mm compression' }],
      imports: [{ file: 'Shop.json', at: 1700000000000, added: 1, updated: 0 }],
    });
    useCuttingData.setState({ saved: { '12|4|4 mm compression@birch': { feed: 1950, stepdown: 2.5 } } });
    useHoldHardware.setState({ hardware: { ...kDefaultHardware, clamp: { ...kDefaultHardware.clamp, d: 8 } } });

    const exported = exportSettingsBackup();
    useToolLibrary.setState({ bits: [], imports: [] });
    useCuttingData.setState({ saved: {} });
    useHoldHardware.setState({ hardware: kDefaultHardware });

    const parsed = parseSettingsBackup(exported);
    expect(parsed.kind).toBe('settings');
    restoreSettingsBackup(parsed);

    expect(useToolLibrary.getState().bits).toHaveLength(1);
    expect(useToolLibrary.getState().bits[0]!.name).toBe('4 mm compression');
    expect(useToolLibrary.getState().imports).toHaveLength(1);
    expect(useCuttingData.getState().saved).toEqual({ '12|4|4 mm compression@birch': { feed: 1950, stepdown: 2.5 } });
    expect(useHoldHardware.getState().hardware.clamp.d).toBe(8);

    // v4 backup without CAM store fields still parses and restores cleanly.
    const v4WithoutCam = superjson.stringify({
      format: 'camnc-settings-backup',
      version: 4,
      settings: { machine: { host: 'legacy.local' } },
    });
    const legacy = parseSettingsBackup(v4WithoutCam);
    restoreSettingsBackup(legacy);
    expect(useStore.getState().machine).toEqual({ host: 'legacy.local' });
    expect(useToolLibrary.getState().bits).toHaveLength(1);
  });

  it('uploads restored CAM stores (not stale pre-restore state) when restoring while signed in', async () => {
    // Seed stale pre-restore CAM state in memory.
    useToolLibrary.setState({
      bits: [{ id: 'stale', source: 'custom', number: 1, diameter: 2, name: 'Stale bit' }],
      imports: [],
    });
    useCuttingData.setState({ saved: { '1|2|Stale bit@oak': { feed: 100 } } });
    useHoldHardware.setState({ hardware: { ...kDefaultHardware, clamp: { ...kDefaultHardware.clamp, d: 3 } } });

    const fetchMock = vi
      .spyOn(window, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ updatedAt: 't1' }), { status: 200, headers: { ETag: '"r1"' } }));
    setSettingsAuth(async () => 'token');

    const backupFile = superjson.stringify({
      format: 'camnc-settings-backup',
      version: 4,
      settings: {
        machine: { host: 'restored.local' },
        toolLibrary: {
          bits: [{ id: 'restored-bit', source: 'custom', number: 5, diameter: 8, name: 'Restored 8 mm' }],
          imports: [],
        },
        cuttingData: { '5|8|Restored 8 mm@oak': { feed: 2500 } },
        holdHardware: { ...kDefaultHardware, clamp: { ...kDefaultHardware.clamp, d: 14 } },
      },
    });

    restoreSettingsBackup(parseSettingsBackup(backupFile));

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const uploaded = superjson.deserialize(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)) as {
      state: {
        machine?: { host: string };
        toolLibrary?: { bits: { name: string }[] };
        cuttingData?: Record<string, { feed: number }>;
        holdHardware?: { clamp: { d: number } };
      };
    };
    expect(uploaded.state.machine).toEqual({ host: 'restored.local' });
    expect(uploaded.state.toolLibrary?.bits.map(b => b.name)).toEqual(['Restored 8 mm']);
    expect(uploaded.state.cuttingData).toEqual({ '5|8|Restored 8 mm@oak': { feed: 2500 } });
    expect(uploaded.state.holdHardware?.clamp.d).toBe(14);
  });
});
