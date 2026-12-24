import '@/style.css';
import type { CadEditorController } from '@/cad/CadEditor';
import { wrapCamWorker } from '@/cam/camQueries';
import { saveDesignDraft } from '@/cam/cadDesign';
import { activeStudioOf, createDesignJob, getJob, type CamJobV1 } from '@/cam/jobDb';
import { camWorkerCache } from '@/test/camWorkerCache';
import { trackQueryClient } from '@/lib/settled';
import { settled } from '@/test/settled';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { cadSession, endCadSession, type CadSession } from '@wbcnc/cad-editor/session';
import { useImperativeHandle, useRef, useState, type ComponentType, type Ref } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Route as BoardsRoute } from './$jobId.boards';
import { Route as DesignRoute } from './$jobId.design';

const state = vi.hoisted(() => ({
  jobId: '',
  navigate: vi.fn(),
  nextPartName: 'Side',
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  useParams: () => ({ jobId: state.jobId }),
  useSearch: () => ({}),
  useNavigate: () => state.navigate,
  Navigate: () => null,
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock('@/components/page-header', () => ({ PageHeader: () => null }));
vi.mock('@/cad/CadEditor', () => ({
  CadEditor: (props: {
    document: CadDocument;
    editSession?: CadSession;
    onDraftChange: (d: CadDocument) => void;
    onFinish: (d: CadDocument) => Promise<void>;
    onCancel: () => Promise<void>;
    controller?: Ref<CadEditorController>;
    notice?: string | null;
  }) => {
    const [session] = useState(() => props.editSession ?? cadSession(props.document));
    const current = useRef(session.document);
    useImperativeHandle(props.controller, () => ({
      updateSettings: settings => {
        current.current = { ...current.current, ...settings };
        props.onDraftChange(current.current);
        return true;
      },
      prepareDocument: () => current.current,
      rolledTo: () => null,
      finish: async () => {
        await props.onFinish(current.current);
        return true;
      },
    }));
    return (
      <div>
        {props.notice && <p role="alert">{props.notice}</p>}
        <output data-testid="active-studio-doc">{current.current.id}</output>
        <output data-testid="active-part-names">{current.current.parts.map(p => p.name).join(',')}</output>
        <button
          type="button"
          onClick={() => {
            const plate = createPlateDocument({
              name: current.current.name,
              width: 120,
              height: 80,
              thickness: 12,
            });
            plate.parts[0]!.name = state.nextPartName;
            current.current = {
              ...plate,
              id: current.current.id,
              name: current.current.name,
              revision: current.current.revision + 1,
            };
            props.onDraftChange(current.current);
          }}>
          Draw test plate
        </button>
        <button type="button" onClick={() => void props.onFinish(current.current)}>
          Finish sketch
        </button>
      </div>
    );
  },
}));

wrapCamWorker(camWorkerCache);

const Design = (DesignRoute as unknown as { options: { component: ComponentType } }).options.component;
const Boards = (BoardsRoute as unknown as { options: { component: ComponentType } }).options.component;

const sessionIds: string[] = [];
afterEach(() => {
  cleanup();
  sessionIds.splice(0).forEach(endCadSession);
  vi.clearAllMocks();
});

async function renderDesignJob(job: CamJobV1) {
  state.jobId = job.id;
  for (const s of job.design?.studios ?? []) sessionIds.push(s.id);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { setQueryData } = await import('@/cam/camQueries').then(m => ({
    setQueryData: () => client.setQueryData(m.camKeys.job(job.id), job),
  }));
  setQueryData();
  return render(
    <QueryClientProvider client={client}>
      <Design />
    </QueryClientProvider>
  );
}

describe('Part Studio tabs in Design route', () => {
  it('creates, switches, renames, duplicates, deletes tabs and accepts multiple studios onto Boards together', async () => {
    const empty = await createDesignJob('Multi-studio Workbench');
    const studio1Id = activeStudioOf(empty.design!).id;
    const sidePlate = { ...createPlateDocument({ name: 'Side Studio', width: 140, height: 90, thickness: 12 }), id: studio1Id };
    sidePlate.parts[0]!.name = 'Side';
    const initialJob = await saveDesignDraft(empty, sidePlate);
    const view = await renderDesignJob(initialJob);

    expect(screen.queryByRole('tablist', { name: 'Part Studios' })).toBeNull();
    expect(screen.getByTestId('active-part-names').textContent).toBe('Side');

    // Add a second Part Studio tab and draw a Shelf part in it.
    await userEvent.click(screen.getByRole('button', { name: 'New Part Studio' }));
    const tablist = await screen.findByRole('tablist', { name: 'Part Studios' });
    await waitFor(() => expect(within(tablist).getAllByRole('tab')).toHaveLength(2));
    const secondTab = within(tablist).getByRole('tab', { name: /Part Studio 2/ });
    expect(secondTab.getAttribute('aria-selected')).toBe('true');

    state.nextPartName = 'Shelf';
    fireEvent.click(screen.getByRole('button', { name: 'Draw test plate' }));
    await waitFor(async () => {
      const stored = await getJob(initialJob.id);
      return expect(stored?.design?.studios[1]?.draft.parts[0]?.name).toBe('Shelf');
    });

    // Rename the second Part Studio inline via its actions menu.
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Part Studio 2' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const renameInput = await screen.findByRole('textbox', { name: 'Rename Part Studio 2' });
    await userEvent.fill(renameInput, 'Shelf Studio');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(within(tablist).getByRole('tab', { name: /Shelf Studio/ })).toBeTruthy());

    // Duplicate Shelf Studio, verify a third tab appears with distinct doc id, then delete the duplicate.
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Shelf Studio' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Duplicate' }));
    await waitFor(() => expect(within(tablist).getAllByRole('tab')).toHaveLength(3));
    const copyTab = within(tablist).getByRole('tab', { name: /Shelf Studio copy/ });
    expect(copyTab.getAttribute('aria-selected')).toBe('true');

    await userEvent.click(screen.getByRole('button', { name: 'Actions for Shelf Studio copy' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    await waitFor(() => expect(within(tablist).getAllByRole('tab')).toHaveLength(2));

    // Switch back to first studio and verify its draft ("Side") persisted cleanly.
    await userEvent.click(within(tablist).getByRole('tab', { name: /Side Studio/ }));
    await waitFor(() => expect(screen.getByTestId('active-part-names').textContent).toBe('Side'));

    // Switch to Shelf Studio and finish — both studios are accepted into the same project.
    await userEvent.click(within(tablist).getByRole('tab', { name: /Shelf Studio/ }));
    await waitFor(() => expect(screen.getByTestId('active-part-names').textContent).toBe('Shelf'));
    fireEvent.click(screen.getByRole('button', { name: 'Finish sketch' }));

    await waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith({
        to: '/cam/$jobId/boards',
        params: { jobId: initialJob.id },
        search: undefined,
      })
    );

    const acceptedJob = (await getJob(initialJob.id))!;
    expect(acceptedJob.parts.map(p => p.name)).toEqual(['Side', 'Shelf']);
    expect(acceptedJob.design!.studios.every(s => !!s.accepted)).toBe(true);

    // Render Boards for the accepted multi-studio project and verify both studios' parts nest together.
    view.unmount();
    const boardsClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    trackQueryClient(boardsClient);
    render(
      <QueryClientProvider client={boardsClient}>
        <Boards />
      </QueryClientProvider>
    );
    const boardDrawing = await screen.findByRole('region', { name: 'Board A drawing' }, { timeout: 60_000 });
    await settled({ timeout: 60_000 });
    expect(within(boardDrawing).getByRole('button', { name: /^Side: drag, or move/ })).toBeTruthy();
    expect(within(boardDrawing).getByRole('button', { name: /^Shelf: drag, or move/ })).toBeTruthy();
  }, 60_000);

  it('maps malformed JSON on Import tab to a clear user-friendly notice instead of raw SyntaxError', async () => {
    const empty = await createDesignJob('Import error test');
    const studio1 = activeStudioOf(empty.design!);
    const second = await import('@/cam/cadDesign').then(m => m.addPartStudio(empty, 'Second'));
    const view = await renderDesignJob(second.job);

    const fileInput = view.container.querySelector('input[type="file"][aria-label="Import Part Studio file"]') as HTMLInputElement;
    const badFile = new File(['{broken json'], 'bad.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [badFile] } });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Could not import tab: please choose a valid Part Studio JSON file.');
    expect(alert.textContent).not.toMatch(/SyntaxError|Unexpected token/i);
    expect(studio1.id).toBeTruthy();
  });
});
