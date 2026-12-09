import { useSyncExternalStore } from 'react';
import type { CadDocument } from '@wbcnc/cad';
import type { CadProposal } from '@wbcnc/cad-editor/proposal';
import type { AgentDraftDetail } from './agentApiClient';

export type AgentBridgeStatus = 'disconnected' | 'connecting' | 'connected' | 'unavailable';

export interface ActiveBridgeDesign {
  jobId: string;
  sessionId?: string;
  document: CadDocument;
  isBlank: boolean;
  getSnapshot: () => CadDocument;
}

export type IncomingProposalHandler = (proposal: CadProposal, draft: AgentDraftDetail) => void;

const tabId = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `tab-${Date.now()}`;

let activeDesign: ActiveBridgeDesign | null = null;
let bridgeStatus: AgentBridgeStatus = 'disconnected';
const linkedDocIds = new Set<string>();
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
  activeDesign = next;
  emit(designStateListeners);
}

export function isChatLinkEnabled(documentId: string | undefined): boolean {
  return !!documentId && linkedDocIds.has(documentId);
}

export function setChatLinkEnabled(documentId: string, enabled: boolean): void {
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
  proposalHandlers.clear();
  emit(statusListeners);
  emit(linkListeners);
  emit(designStateListeners);
}
