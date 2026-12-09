import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { cadVariableScope, createCadPart, createPlateDocument, type CadDocument, type CadPartCut } from '@wbcnc/cad';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BooleanDialog } from './BooleanDialog';
import { pendingProblemNow } from './pendingProblem';
import { ReliefBitContext } from './reliefBit';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function design(): CadDocument {
  const document = createPlateDocument({ width: 300, height: 600, thickness: 18 });
  document.parts[0]!.name = 'Side';
  return { ...document, parts: [...document.parts, { ...createCadPart('Back', 6), id: 'back' }] };
}

const subtract = (tools: string[], targets: string[], more: Partial<CadPartCut> = {}): CadPartCut => ({
  id: 'cut',
  operation: 'subtract',
  tools,
  targets,
  clearance: 0,
  ...more,
});

/** A new Subtract with `back` picked as its tool; `pick` picks more into the box being filled. */
function picking(document: CadDocument, onSave: (change: unknown) => void, props: Partial<Parameters<typeof BooleanDialog>[0]> = {}) {
  const dialog = (pick: { partId: string; seq: number } | null) => (
    <BooleanDialog document={document} operation="subtract" pick={pick} onSave={onSave} onClose={() => {}} {...props} />
  );
  // A pick the dialog opens with is one made before it: only later ones go in its boxes.
  const view = render(dialog(null));
  view.rerender(dialog({ partId: 'back', seq: 1 }));
  return (partId: string, seq: number) => view.rerender(dialog({ partId, seq }));
}

const ok = () => screen.getByRole('button', { name: 'OK' });

describe('a Boolean › Subtract', () => {
  it('starts as a Subtract, picks the targets after the tools, and cuts with the design’s fit', async () => {
    const document = design(),
      side = document.parts[0]!.id,
      onSave = vi.fn();
    const pick = picking(document, onSave, { variables: { fit: { value: 0.3, kind: 'length' } } });
    expect(screen.getByRole('tab', { name: 'Subtract' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText('Clearance')).toHaveProperty('value', 'fit');
    expect(within(screen.getByRole('group', { name: 'Tools' })).getByText('Back')).toBeDefined();
    expect(screen.getByRole('group', { name: 'Targets' }).hasAttribute('data-active')).toBe(true);
    expect(ok()).toBeDisabled();
    pick(side, 2);
    expect(within(screen.getByRole('group', { name: 'Targets' })).getByText('Side')).toBeDefined();
    fireEvent.click(ok());
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'subtract', tools: ['back'], targets: [side], clearance: 0.3, clearanceExpression: 'fit' })
      )
    );
  });

  it('starts at 0.2 mm without a fit variable, refuses negative clearance, and lets a self-subtract commit to fail on its row', async () => {
    const document = design(),
      onSave = vi.fn();
    const pick = picking(document, onSave);
    expect(screen.getByLabelText('Clearance')).toHaveProperty('value', '0.2');
    pick(document.parts[0]!.id, 2);
    // A second click takes a picked part out again.
    pick(document.parts[0]!.id, 3);
    expect(within(screen.getByRole('group', { name: 'Targets' })).queryByText('Side')).toBeNull();
    pick(document.parts[0]!.id, 4);
    fireEvent.change(screen.getByLabelText('Clearance'), { target: { value: '-1' } });
    expect(ok()).toHaveAttribute('aria-description', expect.stringMatching(/less than nothing/));
    expect(onSave).not.toHaveBeenCalled();
    cleanup();
    const partId = document.parts[0]!.id;
    render(<BooleanDialog document={document} step={subtract([partId], [partId])} onSave={onSave} onClose={() => {}} />);
    expect(ok()).toBeEnabled();
    await waitFor(() => expect(pendingProblemNow()).toBe('Boolean operation failed to return a valid part.'));
    fireEvent.click(ok());
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ operation: 'subtract', tools: [partId], targets: [partId] }))
    );
  });

  it('keeps an exact-copy target, and picks one as exactly that copy', async () => {
    const document = design(),
      side = document.parts[0]!;
    side.copies = [{ id: 'pattern:1', name: 'Other side' }];
    const onSave = vi.fn();
    const step = subtract(['back'], [`${side.id}:pattern:1`]);
    const view = render(<BooleanDialog document={document} step={step} onSave={onSave} onClose={() => {}} />);
    expect(within(screen.getByRole('group', { name: 'Targets' })).getByText('Other side')).toBeDefined();
    fireEvent.click(ok());
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ targets: step.targets })));
    view.unmount();
    const picked = vi.fn();
    const pick = picking(document, picked);
    pick(`${side.id}:pattern:1`, 2);
    fireEvent.click(ok());
    await waitFor(() => expect(picked).toHaveBeenCalledWith(expect.objectContaining({ targets: [`${side.id}:pattern:1`] })));
  });

  it('refuses a target copy that isn’t made, keeping the saved reference for when it is', async () => {
    const document = design(),
      side = document.parts[0]!,
      targets = [`${side.id}:pattern:2`];
    render(<BooleanDialog document={document} step={subtract(['back'], targets)} onSave={vi.fn()} onClose={() => {}} />);
    expect(ok()).toHaveAttribute('aria-description', expect.stringMatching(/target copy or part is not present/));
    expect(targets).toEqual([`${side.id}:pattern:2`]);
  });

  it('treats a copy and its source part as the same part', () => {
    const document = design(),
      side = document.parts[0]!;
    side.copies = [{ id: 'pattern:1' }];
    render(<BooleanDialog document={document} step={subtract([side.id], [`${side.id}:pattern:1`])} onSave={vi.fn()} onClose={() => {}} />);
    expect(ok()).toHaveAttribute('aria-description', expect.stringMatching(/itself/));
  });

  it('uses whole tools up when Keep tools is unticked, but never a single copy', async () => {
    const document = design(),
      side = document.parts[0]!;
    side.copies = [{ id: 'pattern:1' }];
    const onSave = vi.fn();
    render(<BooleanDialog document={document} step={subtract([`${side.id}:pattern:1`], ['back'])} onSave={onSave} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Keep tools' }));
    expect(ok()).toHaveAttribute('aria-description', expect.stringMatching(/single copy is not supported/));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Keep tools' }));
    fireEvent.click(ok());
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ consumeTools: undefined })));
    cleanup();
    const used = vi.fn();
    render(<BooleanDialog document={document} step={subtract(['back'], [side.id])} onSave={used} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Keep tools' }));
    fireEvent.click(ok());
    await waitFor(() => expect(used).toHaveBeenCalledWith(expect.objectContaining({ consumeTools: true })));
  });
});

describe('a Subtract’s bone corners', () => {
  it('saves this step’s bit diameter with its variable, and previews it', async () => {
    const base = design();
    const document = {
      ...base,
      partCuts: [subtract(['back'], [base.parts[0]!.id])],
      variables: [{ id: 'cutter', name: 'cutter', expression: '6 mm' }],
    };
    const onSave = vi.fn(),
      onPreview = vi.fn();
    render(
      <BooleanDialog
        document={document}
        step={document.partCuts[0]!}
        variables={cadVariableScope(document)}
        onSave={onSave}
        onPreview={onPreview}
        onClose={() => {}}
      />
    );
    expect(screen.getByRole('checkbox', { name: 'Bone corners' })).toHaveProperty('checked', true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Bit diameter' }), { target: { value: 'cutter' } });
    await waitFor(() =>
      expect(onPreview).toHaveBeenLastCalledWith(
        expect.objectContaining({
          partCuts: [expect.objectContaining({ cornerRelief: { diameter: 6, diameterExpression: 'cutter' } })],
        })
      )
    );
    fireEvent.click(ok());
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ cornerRelief: { diameter: 6, diameterExpression: 'cutter' } }))
    );
  });

  it('keeps square corners as saved, and previews a new step with them', async () => {
    const document = design(),
      onSave = vi.fn(),
      onPreview = vi.fn();
    const view = render(
      <BooleanDialog
        document={document}
        step={subtract(['back'], [document.parts[0]!.id], { cornerRelief: null })}
        onSave={onSave}
        onClose={() => {}}
      />
    );
    expect(screen.getByRole('checkbox', { name: 'Bone corners' })).toHaveProperty('checked', false);
    expect(screen.queryByRole('textbox', { name: 'Bit diameter' })).toBeNull();
    fireEvent.click(ok());
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ cornerRelief: null })));
    view.unmount();
    const pick = picking(document, vi.fn(), { onPreview });
    pick(document.parts[0]!.id, 2);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Bone corners' }));
    await waitFor(() =>
      expect(onPreview).toHaveBeenLastCalledWith(
        expect.objectContaining({ partCuts: [expect.objectContaining({ operation: 'subtract', cornerRelief: null })] })
      )
    );
  });

  it('refuses a bit without a positive diameter', () => {
    const document = design();
    render(
      <BooleanDialog
        document={document}
        step={subtract(['back'], [document.parts[0]!.id], { cornerRelief: { diameter: 6 } })}
        onSave={vi.fn()}
        onClose={() => {}}
      />
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Bit diameter' }), { target: { value: '0' } });
    expect(ok()).toHaveAttribute('aria-description', expect.stringMatching(/bit diameter greater than zero/));
  });

  it('starts at the bit the job is planned with, or the app’s default bit outside a job', () => {
    const document = design();
    const planned = render(
      <ReliefBitContext.Provider value={6}>
        <BooleanDialog document={document} operation="subtract" onSave={() => {}} onClose={() => {}} />
      </ReliefBitContext.Provider>
    );
    expect(screen.getByRole('textbox', { name: 'Bit diameter' })).toHaveProperty('value', '6');
    planned.unmount();
    render(<BooleanDialog document={document} operation="subtract" onSave={() => {}} onClose={() => {}} />);
    expect(screen.getByRole('textbox', { name: 'Bit diameter' })).toHaveProperty('value', '3.175');
  });

  it('shows no clearance or bones for a Union or Intersect', () => {
    render(<BooleanDialog document={design()} onSave={() => {}} onClose={() => {}} />);
    expect(screen.queryByRole('group', { name: 'Fit and CNC' })).toBeNull();
    expect(screen.queryByLabelText('Clearance')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Subtract' }));
    expect(screen.getByLabelText('Clearance')).toBeDefined();
  });
});

describe('a Subtract whose target a later step uses up', () => {
  function history(exact: boolean) {
    const document = createPlateDocument({ width: 300, height: 200, thickness: 18 });
    const target = document.parts[0]!;
    target.name = 'Target';
    target.pattern = { id: 'repeat', axis: 'x', count: 2, spacing: 400 };
    target.copies = [{ id: 'repeat:1', pattern: 'repeat' }];
    const tool = createCadPart('Tool'),
      laterTarget = createCadPart('Later target');
    document.parts.push(tool, laterTarget);
    const step = subtract([tool.id], [exact ? `${target.id}:repeat:1` : target.id], { id: 'earlier' });
    document.partCuts = [step, subtract([target.id], [laterTarget.id], { id: 'later', consumeTools: true })];
    return { document, target, step };
  }

  it.each([false, true])('can still be changed (exact copy: %s)', async exact => {
    const { document, step } = history(exact),
      onSave = vi.fn(),
      before = JSON.stringify(document);
    render(<BooleanDialog document={document} step={step} onSave={onSave} onClose={() => {}} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Clearance' }), { target: { value: '0.4' } });
    fireEvent.click(ok());
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ targets: step.targets, clearance: 0.4 })));
    expect(JSON.stringify(document)).toBe(before);
  });

  it.each(['missing copy', 'suppressed copy', 'suppressed pattern', 'suppressed part', 'sketch'] as const)(
    'still refuses a %s target rather than treating every saved reference as available',
    state => {
      const { document, target, step } = history(true);
      if (state === 'missing copy') target.copies = [];
      else if (state === 'suppressed copy') target.copies![0]!.suppressed = true;
      else if (state === 'suppressed pattern') target.pattern!.suppressed = true;
      else if (state === 'suppressed part') target.suppressed = true;
      else target.extrude = false;
      const before = JSON.stringify(document);
      render(<BooleanDialog document={document} step={step} onSave={vi.fn()} onClose={() => {}} />);
      expect(ok()).toHaveAttribute('aria-description', expect.stringMatching(/target copy or part is not present/i));
      expect(JSON.stringify(document)).toBe(before);
    }
  );
});
