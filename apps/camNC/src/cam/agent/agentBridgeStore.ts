import { useSyncExternalStore } from 'react';
import type { CadDocument, CamncProjectFileV1 } from '@wbcnc/cad';
import type { CadProposal } from '@wbcnc/cad-editor/proposal';
import type { AgentDraftDetail } from './agentApiClient';

export type AgentBridgeStatus = 'disconnected' | 'connecting' | 'connected' | 'unavailable';

export interface ActiveBridgeDesign {
  jobId: string;
  sessionId?: string;
  /** True for jobs created/opened from Chat (`job.origin?.kind === 'agent'`). */
  isAgentOrigin?: boolean;
  document: CadDocument;
  projectName?: string;
  studioCount?: number;
  studioIds?: string[];
  studioRevisions?: Record<string, number>;
  activeStudioId?: string;
  hasUnsavedChanges?: boolean;
  isBlank: boolean;
  getSnapshot: () => CadDocument | CamncProjectFileV1;
}

export type IncomingProposalHandler = (proposal: CadProposal, draft: AgentDraftDetail) => void;

const tabId = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `tab-${Date.now()}`;

let activeDesign: ActiveBridgeDesign | null = null;
let bridgeStatus: AgentBridgeStatus = 'disconnected';
const linkedDocIds = new Set<string>();
const explicitJobOverrides = new Map<string, boolean>();
const explicitDocOverrides = new Map<string, boolean>();
const proposalHandlers = new Map<string, IncomingProposalHandler>();
const statusListeners = new Set<() => void>();
const linkListeners = new Set<() => void>();
const designStateListeners = new Set<() => void>();

function emit(listeners: Set<() => void>) {
  for (const listener of listeners) listener();
}

export function getBridgeTabId(): string {
  return tabId;
}

export function getActiveBridgeDesign(): ActiveBridgeDesign | null {
  return activeDesign;
}

export function setActiveBridgeDesign(next: ActiveBridgeDesign | null): void {
  let linkChanged = false;
  if (next) {
    // Respect explicit per-job (or standalone per-doc) toggles; otherwise auto-link agent-origin jobs only.
    const shouldLink = explicitJobOverrides.has(next.jobId)
      ? explicitJobOverrides.get(next.jobId)!
      : explicitDocOverrides.has(next.document.id)
        ? explicitDocOverrides.get(next.document.id)!
        : !!(next.isAgentOrigin ?? next.sessionId);
    const had = linkedDocIds.has(next.document.id);
    if (shouldLink !== had) {
      if (shouldLink) linkedDocIds.add(next.document.id);
      else linkedDocIds.delete(next.document.id);
      linkChanged = true;
    }
  }
  activeDesign = next;
  if (linkChanged) emit(linkListeners);
  emit(designStateListeners);
}

export function isChatLinkEnabled(documentId: string | undefined): boolean {
  return !!documentId && linkedDocIds.has(documentId);
}

export function setChatLinkEnabled(documentId: string, enabled: boolean): void {
  if (activeDesign?.document.id === documentId) {
    explicitJobOverrides.set(activeDesign.jobId, enabled);
  } else {
    explicitDocOverrides.set(documentId, enabled);
  }
  const had = linkedDocIds.has(documentId);
  if (had === enabled) return;
  if (enabled) linkedDocIds.add(documentId);
  else linkedDocIds.delete(documentId);
  emit(linkListeners);
  emit(designStateListeners);
}

export function useChatLinkEnabled(documentId: string): boolean {
  return useSyncExternalStore(
    listener => {
      linkListeners.add(listener);
      return () => linkListeners.delete(listener);
    },
    () => linkedDocIds.has(documentId),
    () => false
  );
}

export function setAgentBridgeStatus(next: AgentBridgeStatus): void {
  if (bridgeStatus === next) return;
  bridgeStatus = next;
  emit(statusListeners);
}

export function getAgentBridgeStatus(): AgentBridgeStatus {
  return bridgeStatus;
}

export function useAgentBridgeStatus(): AgentBridgeStatus {
  return useSyncExternalStore(
    listener => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    getAgentBridgeStatus,
    getAgentBridgeStatus
  );
}

export function subscribeBridgeDesignState(listener: () => void): () => void {
  designStateListeners.add(listener);
  return () => designStateListeners.delete(listener);
}

export function registerBridgeProposalHandler(documentId: string, handler: IncomingProposalHandler): () => void {
  proposalHandlers.set(documentId, handler);
  return () => {
    if (proposalHandlers.get(documentId) === handler) proposalHandlers.delete(documentId);
  };
}

export function dispatchBridgeProposal(documentId: string, proposal: CadProposal, draft: AgentDraftDetail): boolean {
  const handler = proposalHandlers.get(documentId);
  if (!handler) return false;
  handler(proposal, draft);
  return true;
}

export function resetAgentBridgeStore(): void {
  activeDesign = null;
  bridgeStatus = 'disconnected';
  linkedDocIds.clear();
  explicitJobOverrides.clear();
  explicitDocOverrides.clear();
  proposalHandlers.clear();
  emit(statusListeners);
  emit(linkListeners);
  emit(designStateListeners);
}
