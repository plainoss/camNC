import { useEffect, useRef } from 'react';
import { useAuth } from '@clerk/clerk-react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { isCamncProjectFile } from '@wbcnc/cad';
import { cadProposal } from '@wbcnc/cad-editor/proposal';
import { toast } from '@wbcnc/ui/components/sonner';
import { bindProposalWarnings } from '@/cad/assistant/proposalWarnings';
import { camKeys } from '@/cam/camQueries';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { reloadSyncedSettings } from '@/lib/settings-sync/reloadSyncedSettings';
import {
  agentApiClient,
  agentDraftsQueryKey,
  BridgeUnavailableError,
  type AgentApiClient,
  type AgentDraftDetail,
  type AgentDraftSummary,
} from './agentApiClient';
import { setAgentAuthSnapshot, useAgentAuthState, type AgentAuthSnapshot } from './agentAuth';
import {
  dispatchBridgeProposal,
  getActiveBridgeDesign,
  getBridgeTabId,
  isChatLinkEnabled,
  setAgentBridgeStatus,
  subscribeBridgeDesignState,
} from './agentBridgeStore';
import { importAgentDraftJob, resolveAgentDraftTitle, validateAgentDraftDocument, validateAgentDraftProject } from './agentImport';

const kKeepalivePing = 'ping';
const kKeepalivePong = 'pong';
const kDefaultKeepaliveMs = 30_000;
const kDefaultReconnectBaseMs = 2_000;
const kMaxReconnectMs = 60_000;
const kDefaultUnavailableBackoffMs = 60_000;

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type BridgeNavigateFn = (opts: { to: '/cam/$jobId/design'; params: { jobId: string } }) => Promise<void> | void;

export interface UseAgentBridgeOptions {
  auth?: AgentAuthSnapshot;
  client?: AgentApiClient;
  createWebSocket?: (url: string) => WebSocketLike;
  bridgeUrl?: string;
  pathname?: string;
  navigate?: BridgeNavigateFn;
  queryClient?: QueryClient;
  reloadSettings?: () => Promise<boolean>;
  keepaliveMs?: number;
  reconnectBaseMs?: number;
  unavailableBackoffMs?: number;
}

/** Derives the WebSocket `/bridge?ticket=...` URL from `VITE_MCP_BRIDGE_URL` or the active app hostname. */
export function resolveBridgeUrl(
  ticket: string,
  envUrl = import.meta.env.VITE_MCP_BRIDGE_URL as string | undefined,
  loc: Pick<Location, 'protocol' | 'hostname' | 'port'> | undefined = typeof window !== 'undefined' ? window.location : undefined
): string {
  const encoded = encodeURIComponent(ticket);
  const configured = envUrl?.trim();
  if (configured) {
    const wsBase = configured
      .replace(/^http:\/\//i, 'ws://')
      .replace(/^https:\/\//i, 'wss://')
      .replace(/\/bridge\/?$/i, '')
      .replace(/\/+$/, '');
    return `${wsBase}/bridge?ticket=${encoded}`;
  }
  if (loc && (loc.hostname === 'localhost' || loc.hostname === '127.0.0.1')) {
    return `ws://${loc.hostname}:8788/bridge?ticket=${encoded}`;
  }
  if (loc?.hostname?.includes('preview')) {
    return `wss://camnc-mcp-preview.plainoss.workers.dev/bridge?ticket=${encoded}`;
  }
  return `wss://mcp.camnc.app/bridge?ticket=${encoded}`;
}

type IncomingDraftPayload = { draft: AgentDraftDetail | AgentDraftSummary };

type IncomingBridgeMessage =
  | ({ t: 'draft_ready' } & IncomingDraftPayload)
  | ({ t: 'proposal_ready' } & IncomingDraftPayload)
  | { t: 'snapshot_request'; requestId: string }
  | { t: 'settings_updated'; updatedAt?: string; summary?: string };

function buildTabStateMessage() {
  const active = getActiveBridgeDesign();
  return {
    t: 'tab_state' as const,
    tabId: getBridgeTabId(),
    chatLinkEnabled: isChatLinkEnabled(active?.document.id),
    ...(active && {
      documentId: active.document.id,
      documentName: active.document.name,
      revision: active.document.revision,
      ...(active.studioCount &&
        active.studioCount > 1 && {
          studioCount: active.studioCount,
          ...(active.projectName && { projectName: active.projectName }),
        }),
    }),
  };
}

function isProjectsHome(pathname: string): boolean {
  return pathname === '/cam' || pathname === '/cam/';
}

/** Connects the signed-in browser tab to `DesignBridge` over WebSocket and handles live bridge messages. */
export function useAgentBridge(options: UseAgentBridgeOptions = {}) {
  const storeAuth = useAgentAuthState();
  const auth = options.auth ?? storeAuth;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const isSignedIn = auth.isLoaded && auth.isSignedIn && !isDemoMode() && !isDesktopApp();
  const userId = auth.userId;

  useEffect(() => {
    if (!isSignedIn || !userId) {
      setAgentBridgeStatus('disconnected');
      return;
    }

    let disposed = false;
    let ws: WebSocketLike | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
    let attempt = 0;
    const inFlightRevisions = new Set<string>();
    const handledRevisions = new Set<string>();

    const revisionKey = (incoming: { id: string; revisionSeq?: number }) => `${incoming.id}:${incoming.revisionSeq ?? ''}`;

    const clearTimers = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = undefined;
      }
    };

    const sendJson = (payload: unknown) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify(payload));
    };

    const unsubscribeDesign = subscribeBridgeDesignState(() => {
      sendJson(buildTabStateMessage());
    });

    const resolveDraft = async (incoming: AgentDraftDetail | AgentDraftSummary, client: AgentApiClient): Promise<AgentDraftDetail> => {
      if ('document' in incoming && incoming.document !== undefined) return incoming;
      return client.getDraft(incoming.id);
    };

    const openDraftInEditor = async (draft: AgentDraftDetail, client: AgentApiClient, targetJobId?: string) => {
      const { queryClient, navigate } = optionsRef.current;
      const { job } = await importAgentDraftJob(draft, { client, ...(targetJobId && { targetJobId }) });
      queryClient?.setQueryData(camKeys.job(job.id), job);
      void queryClient?.invalidateQueries({ queryKey: camKeys.jobs });
      void queryClient?.invalidateQueries({ queryKey: agentDraftsQueryKey });
      await navigate?.({ to: '/cam/$jobId/design', params: { jobId: job.id } });
    };

    const handleDraftReady = async (incoming: AgentDraftDetail | AgentDraftSummary) => {
      const key = `draft:${revisionKey(incoming)}`;
      if (inFlightRevisions.has(key) || handledRevisions.has(key)) return;
      inFlightRevisions.add(key);
      try {
        const { client = agentApiClient, pathname = '/', queryClient } = optionsRef.current;
        void queryClient?.invalidateQueries({ queryKey: agentDraftsQueryKey });

        let draft: AgentDraftDetail;
        try {
          draft = await resolveDraft(incoming, client);
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : 'Unable to load chat draft.');
          return;
        }
        handledRevisions.add(key);
        const active = getActiveBridgeDesign();

        // Already viewing this session in Part Studio: update ProposalReview live (single studio) or reload clean multi-studio project.
        const incomingIsMultiStudio = isCamncProjectFile(draft.document) && draft.document.studios.length > 1;
        if (active?.sessionId && active.sessionId === draft.sessionId) {
          if (incomingIsMultiStudio || (active.studioCount ?? 1) > 1) {
            if (!active.hasUnsavedChanges) {
              try {
                await openDraftInEditor(draft, client, active.jobId);
                return;
              } catch (cause) {
                toast.error(cause instanceof Error ? cause.message : 'Could not validate updated draft from Chat.');
                return;
              }
            }
            toast(`${draft.title || 'Project'} update ready from Chat`, {
              action: {
                label: 'Open',
                onClick: () => {
                  void openDraftInEditor(draft, client, active.jobId).catch(cause => {
                    toast.error(cause instanceof Error ? cause.message : 'Could not validate updated draft from Chat.');
                  });
                },
              },
            });
            return;
          }
          try {
            const inspected = await validateAgentDraftDocument(draft.document);
            const nextDocument = {
              ...structuredClone(inspected.document),
              id: active.document.id,
              name: resolveAgentDraftTitle(inspected.document.name, draft.title),
            };
            const proposal = cadProposal(active.document, nextDocument);
            bindProposalWarnings(proposal, inspected.report);
            if (dispatchBridgeProposal(active.document.id, proposal, draft)) {
              void client.updateDraftStatus(draft.id, 'opened').catch(() => {});
              return;
            }
          } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : 'Could not validate updated draft from Chat.');
            return;
          }
        }

        if (isProjectsHome(pathname) || active?.isBlank) {
          try {
            await openDraftInEditor(draft, client);
          } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : 'Unable to open chat draft.');
          }
          return;
        }

        toast(`${draft.title || 'Design'} ready from Chat`, {
          action: {
            label: 'Open',
            onClick: () => {
              void openDraftInEditor(draft, client).catch(cause => {
                toast.error(cause instanceof Error ? cause.message : 'Unable to open chat draft.');
              });
            },
          },
        });
      } finally {
        inFlightRevisions.delete(key);
      }
    };

    const handleProposalReady = async (incoming: AgentDraftDetail | AgentDraftSummary) => {
      const key = `proposal:${revisionKey(incoming)}`;
      if (inFlightRevisions.has(key) || handledRevisions.has(key)) return;
      inFlightRevisions.add(key);
      try {
        const { client = agentApiClient, queryClient } = optionsRef.current;
        void queryClient?.invalidateQueries({ queryKey: agentDraftsQueryKey });

        let draft: AgentDraftDetail;
        try {
          draft = await resolveDraft(incoming, client);
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : 'Unable to load proposal from Chat.');
          return;
        }
        handledRevisions.add(key);
        const active = getActiveBridgeDesign();
        const matchesActive =
          !!active && !!draft.targetDocId && (active.document.id === draft.targetDocId || !!active.studioIds?.includes(draft.targetDocId));
        if (!matchesActive) return;

        const incomingIsMultiStudio = isCamncProjectFile(draft.document) && draft.document.studios.length > 1;
        if (incomingIsMultiStudio || (active.studioCount ?? 1) > 1) {
          try {
            const { project } = await validateAgentDraftProject(draft.document);
            const matchesProject = project.studios.some(
              studio => studio.id === draft.targetDocId || !!active.studioIds?.includes(studio.id)
            );
            if (!matchesProject) {
              throw new Error('Proposal document ID does not match the open design.');
            }
            const targetRevision =
              draft.targetDocId !== null
                ? (active.studioRevisions?.[draft.targetDocId] ??
                  (active.document.id === draft.targetDocId ? active.document.revision : undefined))
                : undefined;
            if (draft.baseRevision !== null && targetRevision !== undefined && draft.baseRevision !== targetRevision) {
              toast.error('Chat proposal is out of date — this design was modified in camNC after Chat read it.');
              return;
            }
            toast(`${draft.title || 'Project'} update ready from Chat`, {
              action: {
                label: 'Apply',
                onClick: () => {
                  void openDraftInEditor(draft, client, active.jobId).catch(cause => {
                    toast.error(cause instanceof Error ? cause.message : 'Unable to apply project proposal from Chat.');
                  });
                },
              },
            });
          } catch (cause) {
            toast.error(cause instanceof Error ? cause.message : 'Unable to preview proposal from Chat.');
          }
          return;
        }

        try {
          const inspected = await validateAgentDraftDocument(draft.document);
          if (inspected.document.id !== active.document.id) {
            throw new Error('Proposal document ID does not match the open design.');
          }
          // Preserve baseRevision mismatch so ProposalReview's stale-revision guard refuses Apply automatically.
          const baseDocument =
            draft.baseRevision !== null && draft.baseRevision !== active.document.revision
              ? { ...structuredClone(active.document), revision: draft.baseRevision }
              : active.document;
          const proposal = cadProposal(baseDocument, inspected.document);
          bindProposalWarnings(proposal, inspected.report);
          if (dispatchBridgeProposal(active.document.id, proposal, draft)) {
            void client.updateDraftStatus(draft.id, 'opened').catch(() => {});
          }
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : 'Unable to preview proposal from Chat.');
        }
      } finally {
        inFlightRevisions.delete(key);
      }
    };

    const handleSnapshotRequest = (requestId: string) => {
      const active = getActiveBridgeDesign();
      if (!active || !isChatLinkEnabled(active.document.id)) {
        sendJson({ t: 'snapshot_response', requestId, ok: false, error: 'Open design is not linked to chat.' });
        return;
      }
      try {
        const document = active.getSnapshot();
        sendJson({ t: 'snapshot_response', requestId, ok: true, document });
      } catch (cause) {
        sendJson({
          t: 'snapshot_response',
          requestId,
          ok: false,
          error: cause instanceof Error ? cause.message : 'Unable to read open design snapshot.',
        });
      }
    };

    const handleSettingsUpdated = async (summary?: string) => {
      const reload = optionsRef.current.reloadSettings ?? reloadSyncedSettings;
      try {
        const updated = await reload();
        if (updated && !disposed) {
          toast(summary ? `Settings updated from Chat: ${summary}` : 'Settings updated from Chat');
        }
      } catch {
        if (!disposed) {
          toast.error('Settings were updated from Chat. Reload to sync.');
        }
      }
    };

    const handleMessage = (raw: unknown) => {
      if (typeof raw !== 'string' || raw === kKeepalivePong) return;
      let msg: IncomingBridgeMessage;
      try {
        msg = JSON.parse(raw) as IncomingBridgeMessage;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'snapshot_request' && typeof msg.requestId === 'string') {
        handleSnapshotRequest(msg.requestId);
      } else if (msg.t === 'draft_ready' && msg.draft) {
        void handleDraftReady(msg.draft);
      } else if (msg.t === 'proposal_ready' && msg.draft) {
        void handleProposalReady(msg.draft);
      } else if (msg.t === 'settings_updated') {
        void handleSettingsUpdated(msg.summary);
      }
    };

    const scheduleReconnect = (baseDelay: number) => {
      if (disposed) return;
      const delay = Math.min(kMaxReconnectMs, baseDelay * Math.pow(2, Math.min(attempt, 5)));
      attempt += 1;
      reconnectTimer = setTimeout(() => void connect(), delay);
    };

    const connect = async () => {
      if (disposed) return;
      clearTimers();
      setAgentBridgeStatus('connecting');
      const client = optionsRef.current.client ?? agentApiClient;

      let ticket: string;
      try {
        ({ ticket } = await client.requestBridgeTicket());
      } catch (cause) {
        if (disposed) return;
        if (cause instanceof BridgeUnavailableError) {
          setAgentBridgeStatus('unavailable');
          scheduleReconnect(optionsRef.current.unavailableBackoffMs ?? kDefaultUnavailableBackoffMs);
          return;
        }
        setAgentBridgeStatus('disconnected');
        scheduleReconnect(optionsRef.current.reconnectBaseMs ?? kDefaultReconnectBaseMs);
        return;
      }

      if (disposed) return;
      const url = resolveBridgeUrl(ticket, optionsRef.current.bridgeUrl);
      const socket = (optionsRef.current.createWebSocket ?? (u => new WebSocket(u)))(url);
      ws = socket;

      socket.onopen = () => {
        if (disposed || ws !== socket) return;
        attempt = 0;
        setAgentBridgeStatus('connected');
        sendJson(buildTabStateMessage());
        keepaliveTimer = setInterval(() => {
          if (ws === socket && socket.readyState === WebSocket.OPEN) {
            socket.send(kKeepalivePing);
          }
        }, optionsRef.current.keepaliveMs ?? kDefaultKeepaliveMs);
      };

      socket.onmessage = event => {
        if (disposed || ws !== socket) return;
        handleMessage(event.data);
      };

      socket.onerror = () => {
        // Reconnection is handled cleanly by onclose.
      };

      socket.onclose = () => {
        if (ws === socket) ws = null;
        clearTimers();
        if (disposed) return;
        setAgentBridgeStatus('disconnected');
        scheduleReconnect(optionsRef.current.reconnectBaseMs ?? kDefaultReconnectBaseMs);
      };
    };

    void connect();

    return () => {
      disposed = true;
      unsubscribeDesign();
      clearTimers();
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.close(1000, 'unmounted');
        ws = null;
      }
      setAgentBridgeStatus('disconnected');
    };
  }, [isSignedIn, userId]);
}

/** Root-level mount that syncs Clerk auth state and keeps the live DesignBridge connection active. */
export function AgentBridgeHost() {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth();
  const pathname = useLocation({ select: location => location.pathname });
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  useEffect(() => {
    setAgentAuthSnapshot({
      isLoaded,
      isSignedIn: !!isSignedIn,
      userId: userId ?? null,
      getToken: isSignedIn ? () => getToken() : null,
    });
  }, [isLoaded, isSignedIn, userId, getToken]);

  useAgentBridge({
    pathname,
    navigate: opts => navigate(opts),
    queryClient,
  });

  return null;
}
