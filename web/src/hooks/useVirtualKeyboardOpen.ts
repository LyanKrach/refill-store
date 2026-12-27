import { useSyncExternalStore } from 'react';
import {
  getVirtualKeyboardOpen,
  recheckVirtualKeyboard,
  subscribeVirtualKeyboard,
} from '@/lib/virtualKeyboard';

export { recheckVirtualKeyboard };

/** Indica si el teclado virtual está visible en viewport móvil (`< 768px`). */
export function useVirtualKeyboardOpen(): boolean {
  return useSyncExternalStore(
    subscribeVirtualKeyboard,
    getVirtualKeyboardOpen,
    () => false
  );
}
