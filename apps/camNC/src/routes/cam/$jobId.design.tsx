import { plannedReliefBit } from '@/cam/planSettings';
import { ReliefBitContext } from '@/cad/reliefBit';
import { DesignName, DesignSettings, type DesignSettingsValue } from '@/cam/DesignSettings';
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  cadFaceSketches,
  evaluateCadFeatures,
  faceIsUnderside,
  flipUnderside,
  evaluateCadPart,
  faceSketchDocument,
  removeCadFeature,
  serializeCamncProjectFile,
  withFaceSketchDocument,
  type CadDocument,
} from '@wbcnc/cad';
import { createFileRoute, Navigate, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { zodValidator } from '@tanstack/zod-adapter';
import { z } from 'zod';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@wbcnc/ui/components/button';
import { CamPage } from '@/cam/CamPage';
import { CamJobBar, type CamStageDestination } from '@/cam/CamJobBar';
import { camKeys, useCamJob } from '@/cam/camQueries';
import {
  acceptDesign,
  addPartStudio,
  deletePartStudio,
  duplicatePartStudio,
  importPartStudioTabs,
  renamePartStudio,
  renameProject,
  saveDesignDraft,
  setActivePartStudio,
} from '@/cam/cadDesign';
import { noteDocumentChange, trackPending } from '@/lib/settled';
import {
  acknowledgePendingDesignDraft,
  discardPendingDesignDraft,
  keepPendingDesignDraft,
  pendingDesignDraft,
} from '@/cam/designDraftRecovery';
import {
  activeStudioOf,
  createDesignJob,
  findStudioContainingPart,
  getJob,
  type CamJobV1,
  type PartStudioV1,
  type ProjectDesignV1,
} from '@/cam/jobDb';
import type { FaceSketchScene } from '@/cad/faceSketchScene';
import type { StudioCameraRef } from '@/cad/studioCamera';
import { CadEditor, type CadEditorController } from '@/cad/CadEditor';
import {
  acknowledgeCadSession,
  cadSession,
  endCadSession,
  replaceCadSession,
  syncCadSession,
  type CadSession,
} from '@wbcnc/cad-editor/session';
import { openAtMachine } from '@/cam/machine/openAtMachine';
import { downloadProjectDesignFile } from '@/cam/designFile';
import { StudioExportButton } from '@/cad/export/StudioExportButton';
import { PartStudioTabs } from '@/cad/PartStudioTabs';
import { isBlankDesign } from '@/cad/studioParts';
import { setActiveBridgeDesign } from '@/cam/agent/agentBridgeStore';
import { Download, Plus } from 'lucide-react';
import { useProjectSvgAssetSessions } from '@/cad/svg/useSvgAssetSession';

const designContextSchema = z.object({
  returnTo: z.enum(['boards', 'plan', 'machine']).optional(),
  board: z.string().min(1).optional(),
  part: z.string().min(1).optional(),
  studio: z.string().min(1).optional(),
});
type DesignContext = z.infer<typeof designContextSchema>;
const draftConflictMessage = 'This design changed in another view. Your local sketch is kept; save a copy or use the saved sketch.';
const draftKeptNotice = (message: string) => {
  const reason = message.trim().split(/(?<=[.!?])\s+/u)[0];
  return `Draft kept: ${reason.charAt(0).toLowerCase()}${reason.slice(1).replace(/[.!?]$/, '')}.`;
};

export const Route = createFileRoute('/cam/$jobId/design')({
  component: DesignStep,
  validateSearch: zodValidator(designContextSchema),
});

function DesignStep() {
  const { jobId } = useParams({ from: '/cam/$jobId/design' });
  const context = useSearch({ from: '/cam/$jobId/design' });
  const { data: job, isPending } = useCamJob(jobId);
  if (isPending)
    return (
      <CamPage className="h-app">
        <p className="p-6">Opening design…</p>
      </CamPage>
    );
  if (!job)
    return (
      <CamPage className="h-app">
        <p className="p-6">This design no longer exists.</p>
      </CamPage>
    );
  if (!job.design) return <Navigate to="/cam/$jobId/model" params={{ jobId }} replace />;
  return <DesignSession key={job.id} initialJob={job} context={context} />;
}

function resolveInitialStudio(design: ProjectDesignV1, context: DesignContext): PartStudioV1 {
  if (context.part) {
    const byPart = findStudioContainingPart(design, context.part);
    if (byPart) return byPart;
  }
  if (context.studio) {
    const byStudio = design.studios.find(studio => studio.id === context.studio);
    if (byStudio) return byStudio;
  }
  return activeStudioOf(design);
}

function openStudioSession(jobId: string, studio: PartStudioV1) {
  const recovery = pendingDesignDraft(jobId, studio.draft);
  const session = cadSession(studio.draft);
  if (recovery) {
    syncCadSession(session, recovery.document);
    if (recovery.conflict) {
      acknowledgeCadSession(session, recovery.checkpoint);
      session.conflict = { incoming: studio.draft };
    }
  }
  return { session, recovery };
}

/** Serialize draft writes and acceptance so a late autosave can never replace newer geometry. */
function DesignSession({ initialJob, context }: { initialJob: CamJobV1; context: DesignContext }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [initialOpened] = useState(() => {
    const studio = resolveInitialStudio(initialJob.design!, context);
    return { studio, ...openStudioSession(initialJob.id, studio) };
  });
  const initialStudio = initialOpened.studio;
  const [projectName, setProjectName] = useState(initialJob.name);
  const [designState, setDesignState] = useState<ProjectDesignV1>(() => ({
    ...initialJob.design!,
    activeStudioId: initialStudio.id,
  }));
  const [activeStudioId, setActiveStudioId] = useState(initialStudio.id);
  const activeStudioIdRef = useRef(activeStudioId);
  activeStudioIdRef.current = activeStudioId;
  const [session, setSession] = useState(() => initialOpened.session);
  // The Studio toolbar unmounts while editing a sketch; keep SVG sources retained across all tabs in the project.
  const studioIds = useMemo(() => designState.studios.map(studio => studio.id), [designState.studios]);
  useProjectSvgAssetSessions(studioIds);
  // The editor joins the recovered session using its durable checkpoint, so it does not acknowledge unsaved work.
  const [editorDocument, setEditorDocument] = useState(initialStudio.draft);
  const [editorEpoch, setEditorEpoch] = useState(0);
  // Back from a face sketch, the editor opens where the sketch was opened: the Part Studio with its step selected, or
  // the part's own view, where its new regions are cut.
  const [returnTo, setReturnTo] = useState<{ partId: string; studio: boolean; stepId?: string } | null>(null);
  const [faceEdit, setFaceEdit] = useState<{
    base: CadDocument;
    partId: string;
    sketchId: string;
    scene?: FaceSketchScene;
    fromStudio?: boolean;
  } | null>(null);
  const cameraStates = useRef(
    new Map<string, { part: MutableRefObject<StudioCameraRef['current']>; studio: MutableRefObject<StudioCameraRef['current']> }>()
  );
  const camerasFor = (studioId: string) => {
    let entry = cameraStates.current.get(studioId);
    if (!entry) {
      entry = { part: { current: null }, studio: { current: null } };
      cameraStates.current.set(studioId, entry);
    }
    return entry;
  };
  const activeCameras = camerasFor(activeStudioId);
  const [conflicted, setConflicted] = useState(!!initialOpened.session.conflict);
  const [recovering, setRecovering] = useState(false);
  const [tabBusy, setTabBusy] = useState(false);
  const activeSession = useRef<CadSession>(session);
  const recoveryInProgress = useRef(false);
  const persisted = useRef(initialJob);
  const queue = useRef(Promise.resolve());
  const failure = useRef<Error | null>(initialOpened.session.conflict ? new Error(draftConflictMessage) : null);
  const editor = useRef<CadEditorController>(null);
  const [settings, setSettings] = useState<DesignSettingsValue>(initialOpened.session.document);
  const unitPreference = useRef(initialOpened.session.document.lengthUnit);
  const updateSettings = (value: DesignSettingsValue) => editor.current?.updateSettings(value) ?? false;
  const stageDestination = useRef<CamStageDestination | null>(null);
  const [navigationPending, setNavigationPending] = useState(false);
  const [status, setStatus] = useState('Draft saved');
  const [bridgeSeq, setBridgeSeq] = useState(0);
  const [error, setError] = useState<string | null>(initialOpened.session.conflict ? draftConflictMessage : null);
  const returnToContext = async (jobId: string, destination = context) => {
    if (destination.returnTo === 'machine') {
      const to = openAtMachine(jobId, destination.board);
      await navigate(to === '/start' ? { to, search: { for: 'cam', job: jobId, board: destination.board } } : { to });
    } else {
      await navigate({
        to: destination.returnTo === 'plan' ? '/cam/$jobId/plan' : '/cam/$jobId/boards',
        params: { jobId },
        search: destination.board ? { board: destination.board } : undefined,
      });
    }
  };
  const show = (job: CamJobV1) => {
    persisted.current = job;
    setProjectName(job.name);
    if (job.design) {
      setDesignState(job.design);
      const currentActive = job.design.studios.find(s => s.id === activeStudioIdRef.current) ?? activeStudioOf(job.design);
      if (currentActive.id === activeSession.current.document.id) {
        acknowledgeCadSession(activeSession.current, currentActive.draft);
        acknowledgePendingDesignDraft(job.id, currentActive.draft);
      }
    }
    queryClient.setQueryData(camKeys.job(job.id), job);
    void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
  };
  const queueDraft = (targetSession: CadSession, document: CadDocument) => {
    if (recoveryInProgress.current || activeSession.current !== targetSession || activeStudioIdRef.current !== document.id) return;
    if (!keepPendingDesignDraft(initialJob.id, targetSession.saved, document))
      setError('Reload recovery is unavailable. Wait for Draft saved before reloading.');
    setSettings({ name: document.name, lengthUnit: document.lengthUnit });
    setDesignState(previous => ({
      ...previous,
      studios: previous.studios.map(studio =>
        studio.id === document.id ? { ...studio, name: document.name.trim() || studio.name, draft: document } : studio
      ),
    }));
    setBridgeSeq(seq => seq + 1);
    if (unitPreference.current !== document.lengthUnit) {
      unitPreference.current = document.lengthUnit;
      setEditorDocument(document);
      setFaceEdit(previous => (previous ? { ...previous, base: document } : null));
      setEditorEpoch(epoch => epoch + 1);
    }
    noteDocumentChange();
    setStatus('Saving draft…');
    queue.current = trackPending(
      'save',
      queue.current
        .then(async () => {
          if (activeSession.current !== targetSession || activeStudioIdRef.current !== document.id) return;
          const savedStudio = persisted.current.design?.studios.find(studio => studio.id === document.id);
          const source = savedStudio ? JSON.stringify(savedStudio.draft) : '';
          if (source !== JSON.stringify(document) || source !== JSON.stringify(targetSession.saved))
            show(await saveDesignDraft(persisted.current, document, targetSession.saved));
          else acknowledgePendingDesignDraft(initialJob.id, document);
          failure.current = null;
          setError(null);
          setStatus('Draft saved');
        })
        .catch((cause: unknown) => {
          if (activeSession.current !== targetSession || activeStudioIdRef.current !== document.id) return;
          const problem = cause instanceof Error ? cause : new Error(String(cause));
          if (problem.name === 'CadDraftConflict') setConflicted(true);
          failure.current = problem;
          setError(problem.message);
          setStatus('Draft could not be saved');
        })
    );
  };
  const draft = (document: CadDocument) => queueDraft(session, document);
  useEffect(() => {
    if (initialOpened.recovery && !initialOpened.recovery.conflict) queueDraft(initialOpened.session, initialOpened.recovery.document);
    // Resume the interrupted queue once on opening, using the durable source as the optimistic checkpoint.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const finish = async (document: CadDocument) => {
    draft(document);
    await queue.current;
    if (failure.current) throw failure.current;
    setStatus('Finishing sketch…');
    try {
      const saved = await acceptDesign(persisted.current, document);
      show(saved);
      const destination = stageDestination.current;
      await returnToContext(saved.id, destination ? { returnTo: destination.stage, board: destination.board } : context);
    } catch (cause) {
      setStatus('Draft saved');
      setError(draftKeptNotice(cause instanceof Error ? cause.message : String(cause)));
      throw cause;
    }
  };
  const cancel = async () => {
    // CadEditor first restores its entry checkpoint through onDraftChange.
    await queue.current;
    if (failure.current) throw failure.current;
    const hasAccepted = persisted.current.design?.studios.some(studio => !!studio.accepted);
    if (!context.returnTo && !hasAccepted) await navigate({ to: '/cam' });
    else await returnToContext(initialJob.id);
  };
  const recoverCopy = async () => {
    const prepared = editor.current?.prepareDocument();
    if (!prepared || recoveryInProgress.current) return;
    // A face editor holds one sketch, so the copy needs the rest of the design around it.
    const document = faceEdit ? withFaceSketchDocument(faceEdit.base, faceEdit.partId, faceEdit.sketchId, prepared) : prepared;
    recoveryInProgress.current = true;
    setRecovering(true);
    try {
      // Preparation applies valid pending values through the same guarded draft queue.
      // A rejected original write does not prevent preserving the local source in a new job.
      await queue.current;
      const name = `${document.name} (recovered copy)`;
      const empty = await createDesignJob(name);
      const targetStudio = activeStudioOf(empty.design!);
      const copy = { ...structuredClone(document), id: targetStudio.draft.id, name };
      const saved = await saveDesignDraft(empty, copy);
      queryClient.setQueryData(camKeys.job(saved.id), saved);
      void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
      await navigate({ to: '/cam/$jobId/design', params: { jobId: saved.id } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      recoveryInProgress.current = false;
      setRecovering(false);
    }
  };
  /** The whole design as edited so far. A face editor holds one sketch, so it needs the rest of the design around it. */
  const currentDesign = () => {
    const prepared = editor.current?.prepareDocument();
    if (!prepared) return session.document;
    return faceEdit ? withFaceSketchDocument(faceEdit.base, faceEdit.partId, faceEdit.sketchId, prepared) : prepared;
  };
  const currentProjectSnapshot = () => {
    const activeDoc = currentDesign();
    const studios = persisted.current.design?.studios ?? designState.studios;
    if (studios.length <= 1) return activeDoc;
    return serializeCamncProjectFile({
      name: persisted.current.name || 'Untitled project',
      studios: studios.map(studio => (studio.id === activeStudioId ? activeDoc : studio.draft)),
      activeStudioId,
    });
  };
  const snapshotGetter = useRef(currentProjectSnapshot);
  snapshotGetter.current = currentProjectSnapshot;
  useEffect(() => {
    const doc = session.document;
    const studioRevisions = Object.fromEntries(
      designState.studios.map(studio => [studio.id, studio.id === activeStudioId ? doc.revision : studio.draft.revision])
    );
    const hasUnsavedChanges = !!faceEdit || session.past.length > 0 || JSON.stringify(doc) !== JSON.stringify(session.saved);
    setActiveBridgeDesign({
      jobId: initialJob.id,
      sessionId: initialJob.origin?.kind === 'agent' ? initialJob.origin.sessionId : undefined,
      isAgentOrigin: initialJob.origin?.kind === 'agent',
      document: doc,
      projectName: persisted.current.name,
      studioCount: designState.studios.length,
      studioIds: designState.studios.map(studio => studio.id),
      studioRevisions,
      activeStudioId,
      hasUnsavedChanges,
      isBlank:
        designState.studios.length === 1 &&
        !designState.studios.some(studio => !!studio.accepted) &&
        session.past.length === 0 &&
        isBlankDesign(doc),
      getSnapshot: () => snapshotGetter.current(),
    });
  }, [initialJob.id, initialJob.origin, designState.studios, activeStudioId, session, settings, editorEpoch, faceEdit, bridgeSeq]);
  useEffect(() => () => setActiveBridgeDesign(null), []);
  const saveToFile = () => downloadProjectDesignFile(persisted.current, currentDesign());
  const mountStudio = (nextStudio: PartStudioV1, options?: { clearPartParam?: boolean }) => {
    const { session: nextSession, recovery: nextRecovery } = openStudioSession(initialJob.id, nextStudio);
    setFaceEdit(null);
    activeStudioIdRef.current = nextStudio.id;
    setActiveStudioId(nextStudio.id);
    activeSession.current = nextSession;
    setSession(nextSession);
    setSettings(nextSession.document);
    unitPreference.current = nextSession.document.lengthUnit;
    setEditorDocument(nextStudio.draft);
    setReturnTo(null);
    setEditorEpoch(epoch => epoch + 1);
    setConflicted(!!nextSession.conflict);
    failure.current = nextSession.conflict ? new Error(draftConflictMessage) : null;
    setError(nextSession.conflict ? draftConflictMessage : null);
    setStatus('Draft saved');
    if (nextRecovery && !nextRecovery.conflict) queueDraft(nextSession, nextRecovery.document);
    void navigate({
      to: '/cam/$jobId/design',
      params: { jobId: initialJob.id },
      search: prev => ({ ...prev, studio: nextStudio.id, ...(options?.clearPartParam && { part: undefined }) }),
      replace: true,
    });
  };
  useEffect(() => {
    if (initialJob === persisted.current || !initialJob.design) return;
    const nextDraftId = initialJob.origin?.kind === 'agent' ? initialJob.origin.draftId : undefined;
    const prevDraftId = persisted.current.origin?.kind === 'agent' ? persisted.current.origin.draftId : undefined;
    if (nextDraftId === prevDraftId && initialJob.updatedAt === persisted.current.updatedAt) {
      return;
    }
    const prevActiveId = activeStudioIdRef.current;
    endCadSession(activeSession.current.document.id);
    discardPendingDesignDraft(initialJob.id);
    persisted.current = initialJob;
    setProjectName(initialJob.name);
    const targetStudio = activeStudioOf(initialJob.design);
    const nextDesign: ProjectDesignV1 = { ...initialJob.design, activeStudioId: targetStudio.id };
    setDesignState(nextDesign);
    mountStudio(targetStudio, { clearPartParam: targetStudio.id !== prevActiveId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialJob]);
  const flushActiveDraft = async (): Promise<boolean> => {
    if (faceEdit) {
      setError('Finish or cancel this face sketch first.');
      return false;
    }
    const prepared = editor.current?.prepareDocument();
    if (prepared && activeSession.current === session && JSON.stringify(prepared) !== JSON.stringify(session.document)) {
      queueDraft(session, prepared);
    }
    await queue.current;
    if (failure.current) {
      setError(failure.current.message);
      return false;
    }
    return true;
  };
  const switchToStudio = async (studioId: string) => {
    if (tabBusy || studioId === activeStudioIdRef.current) return;
    setTabBusy(true);
    try {
      if (!(await flushActiveDraft())) return;
      const saved = await setActivePartStudio(persisted.current, studioId);
      show(saved);
      const nextStudio = saved.design?.studios.find(s => s.id === studioId);
      if (nextStudio) mountStudio(nextStudio, { clearPartParam: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTabBusy(false);
    }
  };
  const handleAddStudio = async () => {
    if (tabBusy) return;
    setTabBusy(true);
    try {
      if (!(await flushActiveDraft())) return;
      const { job, studio } = await addPartStudio(persisted.current);
      show(job);
      mountStudio(studio, { clearPartParam: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTabBusy(false);
    }
  };
  const handleDuplicateStudio = async (studioId: string) => {
    if (tabBusy) return;
    setTabBusy(true);
    try {
      if (!(await flushActiveDraft())) return;
      const { job, studio } = await duplicatePartStudio(persisted.current, studioId);
      show(job);
      mountStudio(studio, { clearPartParam: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTabBusy(false);
    }
  };
  const handleRenameStudio = async (studioId: string, name: string) => {
    if (tabBusy) return;
    setTabBusy(true);
    try {
      if (!(await flushActiveDraft())) return;
      const saved = await renamePartStudio(persisted.current, studioId, name);
      if (studioId === activeStudioIdRef.current) {
        const renamed = saved.design?.studios.find(s => s.id === studioId);
        if (renamed) {
          syncCadSession(activeSession.current, renamed.draft);
          setSettings(renamed.draft);
          setEditorDocument(renamed.draft);
          setEditorEpoch(epoch => epoch + 1);
        }
      }
      show(saved);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTabBusy(false);
    }
  };
  const handleDeleteStudio = async (studioId: string) => {
    if (tabBusy) return;
    setTabBusy(true);
    try {
      if (!(await flushActiveDraft())) return;
      const wasActive = studioId === activeStudioIdRef.current;
      const saved = await deletePartStudio(persisted.current, studioId);
      discardPendingDesignDraft(initialJob.id, studioId);
      endCadSession(studioId);
      cameraStates.current.delete(studioId);
      show(saved);
      if (wasActive && saved.design) mountStudio(activeStudioOf(saved.design), { clearPartParam: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTabBusy(false);
    }
  };
  const handleImportStudioFile = async (file: File) => {
    if (tabBusy) return;
    setTabBusy(true);
    try {
      if (!(await flushActiveDraft())) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(await file.text()) as unknown;
      } catch {
        setError('Could not import tab: please choose a valid Part Studio JSON file.');
        return;
      }
      const { job, added } = await importPartStudioTabs(persisted.current, parsed);
      show(job);
      if (added[0]) mountStudio(added[0], { clearPartParam: true });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message.startsWith('This project changed') ? message : 'Could not import tab: please choose a valid Part Studio JSON file.');
    } finally {
      setTabBusy(false);
    }
  };
  const handleRenameProject = (name: string): boolean => {
    if (designState.studios.length <= 1) return updateSettings({ ...settings, name });
    if (tabBusy) return false;
    setTabBusy(true);
    void (async () => {
      try {
        if (!(await flushActiveDraft())) return;
        const saved = await renameProject(persisted.current, name);
        show(saved);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setTabBusy(false);
      }
    })();
    return true;
  };
  const restoreSaved = async () => {
    if (recoveryInProgress.current) return;
    recoveryInProgress.current = true;
    setRecovering(true);
    try {
      await queue.current;
      const current = await getJob(initialJob.id);
      if (!current?.design) throw new Error('This design no longer exists. Save your local sketch as a copy.');
      const targetId = activeStudioIdRef.current;
      const restoredStudio = current.design.studios.find(studio => studio.id === targetId) ?? activeStudioOf(current.design);
      discardPendingDesignDraft(initialJob.id, restoredStudio.id);
      endCadSession(session.document.id);
      if (faceEdit) endCadSession(faceSketchDocument(faceEdit.base, faceEdit.partId, faceEdit.sketchId).id);
      setFaceEdit(null);
      const nextSession = cadSession(restoredStudio.draft);
      activeStudioIdRef.current = restoredStudio.id;
      setActiveStudioId(restoredStudio.id);
      activeSession.current = nextSession;
      persisted.current = current;
      setProjectName(current.name);
      setDesignState(current.design);
      failure.current = null;
      setSession(nextSession);
      setSettings(nextSession.document);
      unitPreference.current = nextSession.document.lengthUnit;
      setEditorDocument(restoredStudio.draft);
      setReturnTo(null);
      setEditorEpoch(epoch => epoch + 1);
      setConflicted(false);
      setError(null);
      setStatus('Draft saved');
      queryClient.setQueryData(camKeys.job(current.id), current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      recoveryInProgress.current = false;
      setRecovering(false);
    }
  };
  const navigateStage = async (destination: CamStageDestination) => {
    if (destination.newTab) {
      setError('Finish the sketch before opening CAM in another tab.');
      return;
    }
    if (tabBusy) {
      setError('Finish updating Part Studios first.');
      return;
    }
    if (faceEdit) {
      setError('Finish or cancel this face sketch first.');
      return;
    }
    if (stageDestination.current || !editor.current) return;
    stageDestination.current = destination;
    setNavigationPending(true);
    setError(null);
    try {
      if (!(await editor.current.finish()))
        setError(
          previous => previous ?? 'Draft kept: complete the current sketch command or resolve the sketch issue before continuing to CAM.'
        );
    } finally {
      stageDestination.current = null;
      setNavigationPending(false);
    }
  };
  const leaveFaceSketch = (document: CadDocument) => {
    const { base, partId, sketchId, fromStudio } = faceEdit!,
      isEmpty = (source: CadDocument) => {
        const face = source.parts.find(part => part.id === partId)?.features?.find(f => f.type === 'sketch' && f.sketch.id === sketchId);
        return face?.type === 'sketch' && !face.sketch.entities.some(entity => entity.type !== 'point') ? face : null;
      },
      empty = isEmpty(document),
      // Adding a new sketch was already one undo step, so finishing it isn't another.
      isNew = !!isEmpty(base);
    // A sketch left empty leaves nothing behind.
    const next = empty ? { ...removeCadFeature(document, partId, empty.id), revision: document.revision + 1 } : document;
    if (next !== document) draft(next);
    if (empty && isNew) session.past.pop();
    replaceCadSession(session, next, isNew ? null : base);
    endCadSession(faceSketchDocument(base, partId, sketchId).id);
    setEditorDocument(session.document);
    const stepId = next.parts.find(part => part.id === partId)?.features?.find(f => f.type === 'sketch' && f.sketch.id === sketchId)?.id;
    setReturnTo({ partId, studio: !!fromStudio, ...(stepId && { stepId }) });
    setEditorEpoch(epoch => epoch + 1);
    setFaceEdit(null);
  };
  const facePartSource = faceEdit && faceEdit.base.parts.find(part => part.id === faceEdit.partId)!,
    facePart = facePartSource && evaluateCadPart(facePartSource).part,
    faceOn = facePartSource && cadFaceSketches(facePartSource).find(face => face.sketch.id === faceEdit!.sketchId)?.on,
    faceBelow = !!facePartSource && !!faceOn && faceIsUnderside(facePartSource, faceOn),
    faceFloor =
      facePartSource && facePart && typeof faceOn === 'object'
        ? evaluateCadFeatures(facePartSource, facePart).part.cuts?.find(cut => cut.id === (faceOn as { floorOf: string }).floorOf)?.outline
        : undefined;
  const projectTitle = designState.studios.length > 1 ? projectName : settings.name;
  return (
    <ReliefBitContext.Provider value={plannedReliefBit(initialJob.plan)}>
      <CamPage className="h-app">
        <CamJobBar
          job={initialJob}
          title={<DesignName name={projectTitle} onRename={handleRenameProject} />}
          onStageNavigate={destination => void navigateStage(destination)}
          navigationPending={navigationPending}
          tools={
            <>
              <DesignSettings value={settings} onSave={updateSettings} />
              {designState.studios.length <= 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-muted-foreground"
                  disabled={conflicted || recovering || tabBusy || !!faceEdit}
                  aria-label="New Part Studio"
                  title="Add another Part Studio tab to this project"
                  onClick={() => void handleAddStudio()}>
                  <Plus /> New Part Studio
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground"
                title={
                  designState.studios.length > 1
                    ? 'Save the project and all of its Part Studios as a .json file. Open it again from Projects.'
                    : 'Save the whole design, with its sketches and features, as a .json file. Open it again from Projects.'
                }
                onClick={saveToFile}>
                <Download /> Save to file
              </Button>
              <StudioExportButton design={currentDesign} rolledTo={() => editor.current?.rolledTo() ?? null} />
            </>
          }
        />
        {designState.studios.length > 1 && (
          <PartStudioTabs
            studios={designState.studios}
            activeStudioId={activeStudioId}
            disabled={conflicted || recovering || tabBusy || !!faceEdit}
            onSelect={id => void switchToStudio(id)}
            onAdd={() => void handleAddStudio()}
            onImportFile={file => void handleImportStudioFile(file)}
            onRename={(id, name) => void handleRenameStudio(id, name)}
            onDuplicate={id => void handleDuplicateStudio(id)}
            onDelete={id => void handleDeleteStudio(id)}
          />
        )}
        <div className="relative min-h-0 flex-1">
          {conflicted && (
            <div
              role="alert"
              className="absolute left-4 right-4 top-12 z-50 flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-background p-3 shadow-md">
              <p className="flex-1 text-sm">{error ?? draftConflictMessage}</p>
              <Button size="sm" disabled={recovering} onClick={() => void recoverCopy()}>
                Save sketch copy
              </Button>
              <Button size="sm" variant="outline" disabled={recovering} onClick={() => void restoreSaved()}>
                Use saved sketch
              </Button>
            </div>
          )}
          {faceEdit && facePart ? (
            <CadEditor
              key={`${faceEdit.sketchId}:${editorEpoch}`}
              document={faceSketchDocument(faceEdit.base, faceEdit.partId, faceEdit.sketchId)}
              faceSketch={{
                outline: faceBelow ? flipUnderside(facePart.outline) : facePart.outline,
                floor: faceBelow && faceFloor ? flipUnderside(faceFloor) : faceFloor,
                label: `${faceFloor ? 'Pocket floor' : faceBelow ? 'Underside' : 'Top face'}${faceBelow ? ', seen from below' : ''}`,
                below: faceBelow,
                scene: faceEdit.scene,
              }}
              onDraftChange={edited => {
                const merged = withFaceSketchDocument(faceEdit.base, faceEdit.partId, faceEdit.sketchId, edited);
                if (activeSession.current === session) syncCadSession(session, merged);
                draft(merged);
              }}
              onFinish={edited => leaveFaceSketch(withFaceSketchDocument(faceEdit.base, faceEdit.partId, faceEdit.sketchId, edited))}
              onCancel={() => {
                const { base } = faceEdit;
                // Cancel first saves the sketch as it was. Carrying on from that saved draft, rather than the copy taken on
                // entry, keeps the next save's checkpoint in step with what's stored.
                void queue.current.then(() => {
                  const savedStudio = persisted.current.design?.studios.find(studio => studio.id === base.id);
                  return leaveFaceSketch(failure.current || !savedStudio ? base : savedStudio.draft);
                });
              }}
              saveStatus={status}
              notice={conflicted ? null : error}
              onDismissNotice={() => setError(null)}
              controller={editor}
            />
          ) : (
            <CadEditor
              key={`${activeStudioId}:${editorEpoch}`}
              document={editorDocument}
              editSession={session}
              partCameraState={activeCameras.part}
              studioCameraState={activeCameras.studio}
              startIn3D={returnTo && !returnTo.studio ? 'part' : true}
              {...(returnTo?.studio && returnTo.stepId && { selectedStepId: returnTo.stepId })}
              onEditFaceSketch={(base, partId, sketchId, scene, fromStudio) => {
                draft(base);
                setFaceEdit({ base, partId, sketchId, scene, fromStudio });
              }}
              preferredPartId={returnTo?.partId ?? context.part}
              onDraftChange={draft}
              onFinish={finish}
              onCancel={cancel}
              onFinishBlocked={reason => setError(draftKeptNotice(reason))}
              saveStatus={status}
              notice={conflicted ? null : error}
              onDismissNotice={() => setError(null)}
              controller={editor}
            />
          )}
        </div>
      </CamPage>
    </ReliefBitContext.Provider>
  );
}
