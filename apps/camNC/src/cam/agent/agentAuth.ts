import { useSyncExternalStore } from 'react';

export type AgentTokenGetter = () => Promise<string | null>;

export interface AgentAuthSnapshot {
  isLoaded: boolean;
  isSignedIn: boolean;
  userId: string | null;
  getToken: AgentTokenGetter | null;
}

const kInitialAuth: AgentAuthSnapshot = {
  isLoaded: false,
  isSignedIn: false,
  userId: null,
  getToken: null,
};

let snapshot: AgentAuthSnapshot = kInitialAuth;
const listeners = new Set<() => void>();

/** Updates the Clerk auth snapshot observed by agent UI components and API clients. */
export function setAgentAuthSnapshot(next: AgentAuthSnapshot): void {
  if (
    snapshot.isLoaded === next.isLoaded &&
    snapshot.isSignedIn === next.isSignedIn &&
    snapshot.userId === next.userId &&
    snapshot.getToken === next.getToken
  ) {
    return;
  }
  snapshot = next;
  for (const listener of listeners) listener();
}

export function resetAgentAuthSnapshot(): void {
  setAgentAuthSnapshot(kInitialAuth);
}

export function getAgentAuthSnapshot(): AgentAuthSnapshot {
  return snapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Reactive auth snapshot that remains safe when ClerkProvider is absent (tests, demo, desktop). */
export function useAgentAuthState(): AgentAuthSnapshot {
  return useSyncExternalStore(subscribe, getAgentAuthSnapshot, getAgentAuthSnapshot);
}
