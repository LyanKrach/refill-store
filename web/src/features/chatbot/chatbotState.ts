import { useSyncExternalStore } from 'react';

export type ChatbotTab = 'refill' | 'support';

interface ChatbotUiState {
  open: boolean;
  preferredTab: ChatbotTab;
}

let state: ChatbotUiState = {
  open: false,
  preferredTab: 'refill',
};

const listeners = new Set<() => void>();

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function openChatbot(tab?: ChatbotTab) {
  const nextTab = tab ?? state.preferredTab;
  if (state.open && state.preferredTab === nextTab) return;
  state = { open: true, preferredTab: nextTab };
  emitChange();
}

export function closeChatbot() {
  if (!state.open) return;
  state = { ...state, open: false };
  emitChange();
}

export function useChatbotOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => state.open,
    () => false
  );
}

export function useChatbotPreferredTab(): ChatbotTab {
  return useSyncExternalStore(
    subscribe,
    () => state.preferredTab,
    () => 'refill'
  );
}
