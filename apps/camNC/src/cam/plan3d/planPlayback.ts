import { useEffect, useMemo, useState } from 'react';
import type { PlanResult, ReleaseProgram } from '../camTypes';
import { buildPlanModel, type PlanModel } from './planModel';

/**
 * What the 3D view, its timeline and the op list share for one program: the playhead, the selected op group and the
 * ops hidden in the toolpath view. Per program: a new one starts at the end (the finished board), nothing selected
 * or hidden.
 */
export interface PlanPlayback {
  model: PlanModel;
  time: number;
  setTime: (t: number) => void;
  /** Index into model.groups. */
  selected: number | null;
  select: (group: number | null) => void;
  hidden: ReadonlySet<number>;
  toggleHidden: (group: number) => void;
  playing: boolean;
  setPlaying: (p: boolean) => void;
  speed: number;
  setSpeed: (s: number) => void;
}

interface PlaybackUi {
  model: PlanModel | null;
  time: number;
  selected: number | null;
  hidden: Set<number>;
}

/** A new program's view state: at its end, with the groups `before` had selected or hidden kept where they still are. */
export function fresh(model: PlanModel | null, before?: PlaybackUi): PlaybackUi {
  // A group by its key, else by its first op's name: a changed setting changes the key (depths, feeds, label).
  const now = model?.groups ?? [];
  const then = before?.model?.groups ?? [];
  const carry = (g: number) => {
    const was = then[g];
    if (!was) return -1;
    const same = now.findIndex(n => n.key === was.key);
    return same >= 0 ? same : now.findIndex(n => n.op.name === was.op.name);
  };
  const selected = before?.selected != null ? carry(before.selected) : -1;
  return {
    model,
    time: model?.total ?? 0,
    selected: selected >= 0 ? selected : null,
    hidden: new Set([...(before?.hidden ?? [])].map(carry).filter(g => g >= 0)),
  };
}

/** The shared view state of `plan`'s program and the guided programs after it, or null while there is none. */
export function usePlanPlayback(plan: PlanResult | undefined, release?: ReleaseProgram[]): PlanPlayback | null {
  const model = useMemo(() => (plan ? buildPlanModel(plan, release) : null), [plan, release]);
  const [ui, setUi] = useState(() => fresh(model));
  // Replanned (a setting changed): the same ops stay selected and hidden; the playhead starts over at the end.
  const current = ui.model === model ? ui : fresh(model, ui);
  const update = (patch: Partial<typeof current>) => setUi({ ...current, ...patch });
  const [playingState, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(20);
  const playing = playingState && !!model;

  useEffect(() => {
    if (!playing || !model) return;
    let last = performance.now();
    let raf = requestAnimationFrame(function tick(now) {
      const dt = (now - last) / 1000;
      last = now;
      setUi(s => {
        if (s.model !== model) return s;
        const next = Math.min(s.time + dt * speed, model.total);
        if (next >= model.total) setPlaying(false);
        return { ...s, time: next };
      });
      raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, model]);

  if (!model) return null;
  const { time, selected, hidden } = current;
  return {
    model,
    time,
    setTime: t => update({ time: t }),
    selected,
    select: g => update({ selected: g }),
    hidden,
    toggleHidden: g => update({ hidden: new Set(hidden.has(g) ? [...hidden].filter(h => h !== g) : [...hidden, g]) }),
    playing,
    setPlaying,
    speed,
    setSpeed,
  };
}
