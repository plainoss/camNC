import { getCncApi } from '@/lib/fluidnc/machine';
import { settledCanvas } from '@/lib/settledCanvas';
import { settled } from '@/test/settled';
import { Canvas, useThree } from '@react-three/fiber';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { Color, Group, InstancedInterleavedBuffer, InterleavedBufferAttribute, Scene } from 'three';
import { Line2, LineGeometry, LineMaterial } from 'three/addons';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ParsedToolpath, parseGCode } from './gcodeParsing';
import { kJobDoneColor, ProgressSplit } from './jobProgress';
import { JobProgressPath } from './JobProgressPath';
import { useJobProgressSplit } from './useJobProgressSplit';

const mockState = vi.hoisted(() => {
  const state = {
    listeners: new Set<() => void>(),
    snapshot: {
      toolpath: null as ParsedToolpath | null,
      toolpathOffset: { x: 0, y: 0, z: 0 },
    },
    setToolpath(toolpath: ParsedToolpath | null) {
      state.snapshot = { ...state.snapshot, toolpath };
      state.listeners.forEach(fn => fn());
    },
    setToolpathOffset(offset: { x: number; y: number; z?: number }) {
      state.snapshot = { ...state.snapshot, toolpathOffset: { x: offset.x, y: offset.y, z: offset.z ?? 0 } };
      state.listeners.forEach(fn => fn());
    },
  };
  return state;
});

vi.mock('@/store/store', async () => {
  const { useSyncExternalStore } = await import('react');
  function useStore<T>(selector: (s: typeof mockState.snapshot) => T): T {
    const snap = useSyncExternalStore(
      listener => {
        mockState.listeners.add(listener);
        return () => mockState.listeners.delete(listener);
      },
      () => mockState.snapshot
    );
    return selector(snap);
  }
  return { useStore };
});

vi.mock('@/lib/fluidnc/machine', async () => {
  const { signal } = await import('@preact/signals-react');
  const api = {
    status: signal<{ wco: { x: number; y: number; z: number } } | null>(null),
    machinePos: signal<{ x: number; y: number; z: number } | null>(null),
    jobProgress: signal<{ file: string; percent: number } | null>(null),
  };
  return {
    getCncApi: () => api,
  };
});

vi.mock('@/lib/machine/jobs', () => ({
  isJobOfToolpath: (file: string) => file.endsWith('/camnc.gcode'),
}));

function resetSignalsAndStore() {
  const api = getCncApi() as unknown as {
    status: { value: { wco: { x: number; y: number; z: number } } | null };
    machinePos: { value: { x: number; y: number; z: number } | null };
    jobProgress: { value: { file: string; percent: number } | null };
  };
  api.status.value = null;
  api.machinePos.value = null;
  api.jobProgress.value = null;
  mockState.snapshot = {
    toolpath: null,
    toolpathOffset: { x: 0, y: 0, z: 0 },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  resetSignalsAndStore();
});

function SceneProbe({ onScene }: { onScene: (scene: Scene) => void }) {
  const scene = useThree(s => s.scene);
  useEffect(() => {
    onScene(scene);
  }, [scene, onScene]);
  return null;
}

function getProgressObjects(scene: Scene): { group: Group; prefixLine: Line2; tipLine: Line2 } {
  const lines: Line2[] = [];
  scene.traverse(obj => {
    if (obj instanceof Line2) lines.push(obj);
  });
  expect(lines).toHaveLength(2);
  // Tip geometry always holds 1 segment; prefix geometry holds toolpath.pathPoints.length - 1 segments (> 1 here).
  const tipLine = lines.find(l => l.geometry.attributes.instanceStart!.count === 1)!;
  const prefixLine = lines.find(l => l !== tipLine)!;
  expect(tipLine).toBeDefined();
  expect(prefixLine).toBeDefined();
  const group = prefixLine.parent as Group;
  expect(group).toBe(tipLine.parent);
  expect(group).toBeInstanceOf(Group);
  return { group, prefixLine, tipLine };
}

describe('useJobProgressSplit', () => {
  it('shares a single cached ProgressSplit object across simultaneous mounted consumers and invalidates on scalar changes', () => {
    const toolpath = parseGCode(
      ['G21 G90', 'G0 X0 Y0 Z5', 'G1 Z-1 F200', 'G1 X20 Y0 F500', 'G1 X20 Y20', 'G1 X0 Y20', 'G1 X0 Y0'].join('\n')
    );
    const api = getCncApi() as unknown as {
      status: { value: { wco: { x: number; y: number; z: number } } | null };
      machinePos: { value: { x: number; y: number; z: number } | null };
      jobProgress: { value: { file: string; percent: number } | null };
    };
    api.status.value = { wco: { x: 0, y: 0, z: 0 } };
    api.machinePos.value = { x: 10, y: 0, z: -1 };
    api.jobProgress.value = { file: 'sd/camnc.gcode', percent: 60 };

    const resultsA: Array<ProgressSplit | null> = [];
    const resultsB: Array<ProgressSplit | null> = [];

    function ConsumerA({ tp }: { tp: ParsedToolpath | null }) {
      'use no memo';
      resultsA.push(useJobProgressSplit(tp));
      return null;
    }
    function ConsumerB({ tp }: { tp: ParsedToolpath | null }) {
      'use no memo';
      resultsB.push(useJobProgressSplit(tp));
      return null;
    }

    const { rerender } = render(
      <>
        <ConsumerA tp={toolpath} />
        <ConsumerB tp={toolpath} />
      </>
    );

    expect(resultsA.at(-1)).not.toBeNull();
    expect(resultsB.at(-1)).toBe(resultsA.at(-1));
    const firstSplit = resultsA.at(-1)!;
    expect(firstSplit.point.x).toBeCloseTo(10);

    // Re-rendering with unchanged scalars still returns the exact shared instance.
    rerender(
      <>
        <ConsumerA tp={toolpath} />
        <ConsumerB tp={toolpath} />
      </>
    );
    expect(resultsA.at(-1)).toBe(firstSplit);
    expect(resultsB.at(-1)).toBe(firstSplit);

    // Updating machinePos invalidates the snapshot cache and both consumers share the new ProgressSplit.
    act(() => {
      api.machinePos.value = { x: 16, y: 0, z: -1 };
    });
    const secondSplit = resultsA.at(-1)!;
    expect(secondSplit).not.toBe(firstSplit);
    expect(secondSplit.point.x).toBeCloseTo(16);
    expect(resultsB.at(-1)).toBe(secondSplit);

    // Updating toolpathOffset invalidates and re-shares across consumers.
    act(() => {
      mockState.setToolpathOffset({ x: 4, y: 0, z: 0 });
    });
    const thirdSplit = resultsA.at(-1)!;
    expect(thirdSplit).not.toBe(secondSplit);
    expect(thirdSplit.point.x).toBeCloseTo(12);
    expect(resultsB.at(-1)).toBe(thirdSplit);

    // Updating job.file to a non-camNC file returns null.
    act(() => {
      api.jobProgress.value = { file: 'sd/external.gcode', percent: 60 };
    });
    expect(resultsA.at(-1)).toBeNull();
    expect(resultsB.at(-1)).toBeNull();
  });
});

describe('JobProgressPath', () => {
  it('updates prefixGeometry.instanceCount and tipGeometry in O(1) without reallocation, translates via group offset, and disposes cleanly', async () => {
    const gcodeA = ['G21 G90', 'G0 X0 Y0 Z5', 'G1 Z-1 F200', 'G1 X20 Y0 F500', 'G1 X20 Y20', 'G1 X0 Y20', 'G1 X0 Y0'].join('\n');
    const gcodeB = ['G21 G90', 'G0 X0 Y0 Z5', 'G1 X50 Y0 F500', 'G1 X50 Y50'].join('\n');
    const tpA = parseGCode(gcodeA);
    const tpB = parseGCode(gcodeB);

    const setPositionsSpy = vi.spyOn(LineGeometry.prototype, 'setPositions');
    const geomDisposeSpy = vi.spyOn(LineGeometry.prototype, 'dispose');
    const matDisposeSpy = vi.spyOn(LineMaterial.prototype, 'dispose');

    const api = getCncApi() as unknown as {
      status: { value: { wco: { x: number; y: number; z: number } } | null };
      machinePos: { value: { x: number; y: number; z: number } | null };
      jobProgress: { value: { file: string; percent: number } | null };
    };

    mockState.setToolpath(tpA);
    api.status.value = { wco: { x: 0, y: 0, z: 0 } };
    // Start right on point 0 (index=1, coincident XY with pathPoints[0] -> prefixCount=0, tip hidden).
    api.machinePos.value = { x: 0, y: 0, z: 5 };
    api.jobProgress.value = { file: 'sd/camnc.gcode', percent: 20 };

    let scene: Scene | null = null;
    const { rerender, unmount } = render(
      <div style={{ width: 640, height: 480 }} {...settledCanvas}>
        <Canvas>
          <SceneProbe onScene={s => (scene = s)} />
          <JobProgressPath />
        </Canvas>
      </div>
    );
    await settled();
    await waitFor(() => expect(scene).not.toBeNull());

    // Built exactly once: 1 prefixGeometry + 1 tipGeometry.
    expect(setPositionsSpy).toHaveBeenCalledTimes(2);

    const { group, prefixLine, tipLine } = getProgressObjects(scene!);
    const prefixGeom = prefixLine.geometry;
    const tipGeom = tipLine.geometry;
    const material = prefixLine.material;

    expect(tipLine.material).toBe(material);
    expect(material.color).toBeInstanceOf(Color);
    expect(`#${material.color.getHexString()}`).toBe(kJobDoneColor);
    expect(material.worldUnits).toBe(false);
    expect(material.linewidth).toBe(3);
    expect(material.transparent).toBe(true);
    expect(material.opacity).toBeCloseTo(0.8);
    expect(material.depthTest).toBe(false);
    expect(material.resolution.x).toBe(640);
    expect(material.resolution.y).toBe(480);
    expect(prefixLine.frustumCulled).toBe(false);
    expect(tipLine.frustumCulled).toBe(false);
    expect(prefixLine.renderOrder).toBe(900);
    expect(tipLine.renderOrder).toBe(900);

    // At index=1 with coincident point (0, 0), prefixCount === 0 (hidden) and tip hidden.
    expect(prefixGeom.instanceCount).toBe(0);
    expect(prefixLine.visible).toBe(false);
    expect(tipLine.visible).toBe(false);

    const tipBuffer = (tipGeom.attributes.instanceStart as InterleavedBufferAttribute).data as InstancedInterleavedBuffer;
    const initialTipVersion = tipBuffer.version;

    // Tick 1: advance onto segment 3 (X 0->20 at Y=0, Z=-1) at X=10.
    act(() => {
      api.jobProgress.value = { file: 'sd/camnc.gcode', percent: 60 };
      api.machinePos.value = { x: 10, y: 0, z: -1 };
    });
    await settled();

    // Zero geometry reallocation! Same LineGeometry objects, no extra setPositions calls.
    expect(setPositionsSpy).toHaveBeenCalledTimes(2);
    expect(getProgressObjects(scene!).prefixLine.geometry).toBe(prefixGeom);
    expect(getProgressObjects(scene!).tipLine.geometry).toBe(tipGeom);
    expect(prefixGeom.instanceCount).toBe(2);
    expect(prefixLine.visible).toBe(true);
    expect(tipLine.visible).toBe(true);
    expect(tipBuffer.version).toBeGreaterThan(initialTipVersion);
    const tipArr1 = tipBuffer.array as Float32Array;
    expect([tipArr1[0], tipArr1[1], tipArr1[2], tipArr1[3], tipArr1[4], tipArr1[5]]).toEqual([0, 0, 25, 10, 0, 25]);

    // Tick 2: advance further onto segment 4 (Y 0->20 at X=20, Z=-1) at Y=12.
    const prevTipVersion = tipBuffer.version;
    act(() => {
      api.jobProgress.value = { file: 'sd/camnc.gcode', percent: 80 };
      api.machinePos.value = { x: 20, y: 12, z: -1 };
    });
    await settled();

    expect(setPositionsSpy).toHaveBeenCalledTimes(2);
    expect(prefixGeom.instanceCount).toBe(3);
    expect(prefixLine.visible).toBe(true);
    expect(tipLine.visible).toBe(true);
    expect(tipBuffer.version).toBeGreaterThan(prevTipVersion);
    const tipArr2 = tipBuffer.array as Float32Array;
    expect([tipArr2[0], tipArr2[1], tipArr2[2], tipArr2[3], tipArr2[4], tipArr2[5]]).toEqual([20, 0, 25, 20, 12, 25]);

    // Offset drag translates the group without rebuilding geometry.
    act(() => {
      mockState.setToolpathOffset({ x: 15, y: -6, z: 0 });
    });
    await settled();
    expect(setPositionsSpy).toHaveBeenCalledTimes(2);
    expect(group.position.x).toBe(15);
    expect(group.position.y).toBe(-6);
    expect(group.position.z).toBe(0);
    expect(getProgressObjects(scene!).prefixLine.geometry).toBe(prefixGeom);

    // Swapping toolpath disposes old prefixGeometry and builds new prefixGeometry once (tipGeometry is reused).
    const disposalsBeforeSwap = geomDisposeSpy.mock.calls.length;
    act(() => {
      mockState.setToolpath(tpB);
      api.machinePos.value = { x: 25, y: -6, z: 5 };
    });
    await settled();
    expect(geomDisposeSpy.mock.calls.length).toBe(disposalsBeforeSwap + 1);
    expect(setPositionsSpy).toHaveBeenCalledTimes(3);
    const swapped = getProgressObjects(scene!);
    expect(swapped.prefixLine.geometry).not.toBe(prefixGeom);
    expect(swapped.tipLine.geometry).toBe(tipGeom);

    // Unmounting disposes the remaining prefixGeometry, tipGeometry, and LineMaterial.
    const geomDisposalsBeforeUnmount = geomDisposeSpy.mock.calls.length;
    const matDisposalsBeforeUnmount = matDisposeSpy.mock.calls.length;
    rerender(
      <div style={{ width: 640, height: 480 }} {...settledCanvas}>
        <Canvas>
          <SceneProbe onScene={s => (scene = s)} />
        </Canvas>
      </div>
    );
    await settled();
    expect(geomDisposeSpy.mock.calls.length).toBe(geomDisposalsBeforeUnmount + 2);
    expect(matDisposeSpy.mock.calls.length).toBe(matDisposalsBeforeUnmount + 1);

    unmount();
  });
});
