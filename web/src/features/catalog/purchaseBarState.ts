import { useSyncExternalStore } from 'react';

interface PurchaseBarUiState {
  visible: boolean;
  heightPx: number;
}

const DEFAULT_MOBILE_HEIGHT_PX = 208;
const MIN_MEASURED_HEIGHT_PX = 120;

let state: PurchaseBarUiState = {
  visible: false,
  heightPx: 0,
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

export function setPurchaseBarState(visible: boolean, heightPx?: number) {
  const nextHeight = visible
    ? Math.max(
        MIN_MEASURED_HEIGHT_PX,
        Math.round(heightPx && heightPx > 0 ? heightPx : state.heightPx || DEFAULT_MOBILE_HEIGHT_PX)
      )
    : 0;
  if (state.visible === visible && state.heightPx === nextHeight) return;
  state = { visible, heightPx: nextHeight };
  emitChange();
}

export function usePurchaseBarState(): PurchaseBarUiState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => ({ visible: false, heightPx: 0 })
  );
}
