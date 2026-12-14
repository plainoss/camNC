import { createCadDocument } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { editCadProject, inspectCadProject, isCadProjectScript, kMaxProjectStudios, project } from './projectEdit';

describe('project(...) multi-studio scripting', () => {
  it('builds independent Part Studios in one CamncProjectFileV1 envelope', async () => {
    const script = project('Holiday Ornaments', p => {
      p.studio('Tree', d => {
        const trunk = d.newPart('Tree', { thickness: 4 });
        trunk.profile.rect({ at: [0, 0], w: 60, h: 90 });
        trunk.expect({ size: [60, 90] });
      });
      p.studio('Snowflake', d => {
        const flake = d.newPart('Snowflake', { thickness: 4 });
        flake.profile.circle({ at: [0, 0], d: 70 });
        flake.expect({ size: [70, 70] });
      });
      p.studio('Reindeer', d => {
        const deer = d.newPart('Reindeer', { thickness: 6 });
        deer.profile.rect({ at: [0, 0], w: 80, h: 55 });
        deer.expect({ size: [80, 55] });
      });
    });

    expect(isCadProjectScript(script)).toBe(true);
    const res = await editCadProject(null, script, { toolpaths: false });
    expect(res.ok).toBe(true);
    expect(res.project.kind).toBe('camnc-project');
    expect(res.project.version).toBe(1);
    expect(res.project.name).toBe('Holiday Ornaments');
    expect(res.project.studios.map(s => s.name)).toEqual(['Tree', 'Snowflake', 'Reindeer']);
    expect(new Set(res.project.studios.map(s => s.id)).size).toBe(3);
    expect(res.project.activeStudioId).toBe(res.project.studios[0]!.id);
    expect(res.studios.every(s => s.result.ok)).toBe(true);
    // Each studio has only its own parts (no cross-studio parts leaked).
    expect(res.studios[0]!.result.parts.filter(p => p.outline.length > 0)).toHaveLength(1);
    expect(res.studios[1]!.result.parts.filter(p => p.outline.length > 0)).toHaveLength(1);
    expect(res.studios[2]!.result.parts.filter(p => p.outline.length > 0)).toHaveLength(1);
  });

  it('supports editing, adding, and removing studios via existingStudio / studio / removeStudio', async () => {
    const initial = await editCadProject(
      null,
      project('Ornament Set', p => {
        p.studio('Tree', d => {
          d.newPart('Tree', { thickness: 4 }).profile.rect({ at: [0, 0], w: 60, h: 80 });
        });
        p.studio('Star', d => {
          d.newPart('Star', { thickness: 4 }).profile.rect({ at: [0, 0], w: 50, h: 50 });
        });
        p.studio('Bell', d => {
          d.newPart('Bell', { thickness: 4 }).profile.circle({ at: [0, 0], d: 45 });
        });
      }),
      { toolpaths: false }
    );
    expect(initial.ok).toBe(true);
    const treeId = initial.project.studios[0]!.id;

    const updated = await editCadProject(
      initial.project,
      project('Updated Set', p => {
        p.existingStudio('Tree', d => {
          const part = d.part('Tree');
          part.profile.clear();
          part.profile.rect({ at: [0, 0], w: 75, h: 95 });
          part.expect({ size: [75, 95] });
        });
        p.removeStudio('Bell');
        p.studio('Angel', d => {
          d.newPart('Angel', { thickness: 5 }).profile.rect({ at: [0, 0], w: 55, h: 70 });
        });
      }),
      { toolpaths: false }
    );

    expect(updated.ok).toBe(true);
    expect(updated.project.name).toBe('Updated Set');
    expect(updated.project.studios.map(s => s.name)).toEqual(['Tree', 'Star', 'Angel']);
    expect(updated.project.studios[0]!.id).toBe(treeId);

    const inspected = await inspectCadProject(updated.project, { toolpaths: false });
    expect(inspected.ok).toBe(true);
    expect(inspected.studios).toHaveLength(3);
  });

  it('preserves studio IDs when rewriting by matching case-insensitive studio name', async () => {
    const first = await editCadProject(
      null,
      project('Coasters', p => {
        p.studio('Hex', d => d.newPart('Hex', { thickness: 6 }).profile.rect({ at: [0, 0], w: 90, h: 90 }));
        p.studio('Round', d => d.newPart('Round', { thickness: 6 }).profile.circle({ at: [0, 0], d: 90 }));
      }),
      { toolpaths: false }
    );
    expect(first.ok).toBe(true);

    const second = await editCadProject(
      first.project,
      project('Coasters v2', p => {
        p.studio('round', d => d.newPart('Round', { thickness: 6 }).profile.circle({ at: [0, 0], d: 100 }));
        p.studio('HEX', d => d.newPart('Hex', { thickness: 6 }).profile.rect({ at: [0, 0], w: 100, h: 100 }));
      }),
      { toolpaths: false }
    );
    expect(second.ok).toBe(true);
    expect(second.project.studios[0]!.id).toBe(first.project.studios[1]!.id);
    expect(second.project.studios[1]!.id).toBe(first.project.studios[0]!.id);
  });

  it('rejects empty, duplicate, missing-target, async, oversized, and failing studio scripts cleanly', async () => {
    const empty = await editCadProject(
      null,
      project('Empty', () => {}),
      { toolpaths: false }
    );
    expect(empty.ok).toBe(false);
    expect(empty.scriptError).toContain('at least one studio');

    const dup = await editCadProject(
      null,
      project('Dup', p => {
        p.studio('Tree', d => d.part('A', { thickness: 4 }).profile.rect({ at: [0, 0], w: 40, h: 40 }));
        p.studio('tree', d => d.part('B', { thickness: 4 }).profile.rect({ at: [0, 0], w: 50, h: 50 }));
      }),
      { toolpaths: false }
    );
    expect(dup.ok).toBe(false);
    expect(dup.scriptError).toContain('Duplicate Part Studio name');

    const missing = await editCadProject(
      createCadDocument('Single'),
      project(p => {
        p.existingStudio('Ghost', d => d.part('Part 1'));
      }),
      { toolpaths: false }
    );
    expect(missing.ok).toBe(false);
    expect(missing.scriptError).toContain('Unknown Part Studio "Ghost"');

    const asyncRes = await editCadProject(null, project((async () => {}) as unknown as () => void), { toolpaths: false });
    expect(asyncRes.ok).toBe(false);
    expect(asyncRes.scriptError).toContain('synchronously');

    const tooMany = await editCadProject(
      null,
      project('Many', p => {
        for (let i = 0; i <= kMaxProjectStudios; i++) {
          p.studio(`Studio ${i + 1}`, d => d.part('P', { thickness: 4 }).profile.rect({ at: [0, 0], w: 40, h: 40 }));
        }
      }),
      { toolpaths: false }
    );
    expect(tooMany.ok).toBe(false);
    expect(tooMany.scriptError).toContain(`at most ${kMaxProjectStudios}`);

    const badExpect = await editCadProject(
      null,
      project('Bad', p => {
        p.studio('Tree', d => {
          const part = d.newPart('Tree', { thickness: 4 });
          part.profile.rect({ at: [0, 0], w: 50, h: 50 });
          part.expect({ size: [99, 99] });
        });
      }),
      { toolpaths: false }
    );
    expect(badExpect.ok).toBe(false);
    expect(badExpect.studios[0]!.result.ok).toBe(false);

    const asyncStudio = await editCadProject(
      null,
      project('Async Studio', p => {
        p.studio('Tree', (async () => {}) as unknown as () => void);
      }),
      { toolpaths: false }
    );
    expect(asyncStudio.ok).toBe(false);
    expect(asyncStudio.scriptError).toContain('synchronously');

    const baseTwo = await editCadProject(
      null,
      project('Two', p => {
        p.studio('Tree', d => d.newPart('Tree', { thickness: 4 }).profile.rect({ at: [0, 0], w: 40, h: 40 }));
        p.studio('Star', d => d.newPart('Star', { thickness: 4 }).profile.rect({ at: [0, 0], w: 40, h: 40 }));
      }),
      { toolpaths: false }
    );
    expect(baseTwo.ok).toBe(true);

    const deltaDup = await editCadProject(
      baseTwo.project,
      project(p => {
        p.existingStudio('Tree', d => d.part('Tree'));
        p.studio('Tree', d => d.newPart('Tree', { thickness: 4 }).profile.rect({ at: [0, 0], w: 50, h: 50 }));
      }),
      { toolpaths: false }
    );
    expect(deltaDup.ok).toBe(false);
    expect(deltaDup.scriptError).toContain('Duplicate Part Studio name');

    const removeActive = await editCadProject(
      baseTwo.project,
      project(p => {
        p.removeStudio('Tree');
      }),
      { toolpaths: false }
    );
    expect(removeActive.ok).toBe(true);
    expect(removeActive.project.activeStudioId).toBe(baseTwo.project.studios[1]!.id);
  });
});
