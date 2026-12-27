export interface KeyboardViewportSnapshot {
  width: number;
  innerHeight: number;
  visualViewportHeight: number;
  visualViewportScale?: number;
}

export interface KeyboardBaselineState {
  baselineWidth: number;
  baselineHeight: number;
}

export interface KeyboardEvaluation {
  open: boolean;
  baseline: KeyboardBaselineState;
}

export const MOBILE_MAX_WIDTH_PX = 768;
export const KEYBOARD_MIN_HEIGHT_DROP_PX = 140;
export const KEYBOARD_HEIGHT_RATIO_THRESHOLD = 0.78;
const ORIENTATION_WIDTH_DELTA_PX = 80;
const PINCH_ZOOM_SCALE_THRESHOLD = 1.05;

/**
 * Calcula si el teclado virtual está abierto en móvil comparando
 * `visualViewport.height` contra la altura base registrada para la orientación actual.
 *
 * Funciona tanto con `interactive-widget=resizes-content` (Chrome Android, donde
 * `innerHeight` y `visualViewport.height` se encogen juntos) como con
 * `resizes-visual` (iOS Safari / WebViews), y no depende de `blur`/`focusout`
 * (el botón Atrás de Android cierra el teclado sin disparar `blur`).
 */
export function evaluateVirtualKeyboard(
  snapshot: KeyboardViewportSnapshot,
  prev: KeyboardBaselineState | null
): KeyboardEvaluation {
  const width = Math.max(0, snapshot.width);
  const innerHeight = Math.max(0, snapshot.innerHeight);
  const vvHeight =
    snapshot.visualViewportHeight > 0 ? snapshot.visualViewportHeight : innerHeight;
  const scale = snapshot.visualViewportScale ?? 1;
  const maxObserved = Math.max(innerHeight, vvHeight);

  let baseline: KeyboardBaselineState;
  if (
    !prev ||
    prev.baselineWidth <= 0 ||
    prev.baselineHeight <= 0 ||
    width >= MOBILE_MAX_WIDTH_PX ||
    Math.abs(width - prev.baselineWidth) > ORIENTATION_WIDTH_DELTA_PX
  ) {
    baseline = {
      baselineWidth: width,
      baselineHeight: maxObserved,
    };
  } else {
    baseline = {
      baselineWidth: prev.baselineWidth,
      baselineHeight: Math.max(prev.baselineHeight, maxObserved),
    };
  }

  if (width >= MOBILE_MAX_WIDTH_PX || scale > PINCH_ZOOM_SCALE_THRESHOLD || baseline.baselineHeight <= 0) {
    return { open: false, baseline };
  }

  const heightDrop = baseline.baselineHeight - vvHeight;
  const heightRatio = vvHeight / baseline.baselineHeight;
  const open =
    heightDrop >= KEYBOARD_MIN_HEIGHT_DROP_PX &&
    heightRatio < KEYBOARD_HEIGHT_RATIO_THRESHOLD;

  return { open, baseline };
}

let isOpen = false;
let baselineState: KeyboardBaselineState | null = null;
let listenersAttached = false;
let rafId: number | null = null;
const followUpTimers = new Set<number>();
const listeners = new Set<() => void>();

function readSnapshot(): KeyboardViewportSnapshot {
  const vv = window.visualViewport;
  return {
    width: window.innerWidth,
    innerHeight: window.innerHeight,
    visualViewportHeight: vv?.height ?? window.innerHeight,
    visualViewportScale: vv?.scale ?? 1,
  };
}

function emitIfChanged(nextOpen: boolean) {
  if (isOpen === nextOpen) return;
  isOpen = nextOpen;
  for (const listener of listeners) {
    listener();
  }
}

function runCheck() {
  if (typeof window === 'undefined') return;
  const result = evaluateVirtualKeyboard(readSnapshot(), baselineState);
  baselineState = result.baseline;
  emitIfChanged(result.open);
}

function clearScheduledChecks() {
  if (typeof window === 'undefined') return;
  if (rafId !== null) {
    window.cancelAnimationFrame(rafId);
    rafId = null;
  }
  for (const timer of followUpTimers) {
    window.clearTimeout(timer);
  }
  followUpTimers.clear();
}

function scheduleCheck(withFollowUp = false) {
  if (typeof window === 'undefined') return;
  if (rafId !== null) {
    window.cancelAnimationFrame(rafId);
  }
  rafId = window.requestAnimationFrame(() => {
    rafId = null;
    runCheck();
  });

  if (withFollowUp) {
    for (const delayMs of [180, 380]) {
      const timer = window.setTimeout(() => {
        followUpTimers.delete(timer);
        runCheck();
      }, delayMs);
      followUpTimers.add(timer);
    }
  }
}

const handleViewportResize = () => scheduleCheck(true);
const handleScrollOrTouch = () => scheduleCheck(false);
const handleFocusOut = () => scheduleCheck(true);

function attachListeners() {
  if (listenersAttached || typeof window === 'undefined') return;
  listenersAttached = true;

  runCheck();
  const vv = window.visualViewport;
  vv?.addEventListener('resize', handleViewportResize);
  vv?.addEventListener('scroll', handleScrollOrTouch);
  window.addEventListener('resize', handleViewportResize);
  window.addEventListener('orientationchange', handleViewportResize);
  window.addEventListener('scroll', handleScrollOrTouch, { passive: true });
  document.addEventListener('focusout', handleFocusOut);
  document.addEventListener('touchend', handleScrollOrTouch, { passive: true });
}

function detachListeners() {
  if (!listenersAttached || typeof window === 'undefined') return;
  listenersAttached = false;
  clearScheduledChecks();

  const vv = window.visualViewport;
  vv?.removeEventListener('resize', handleViewportResize);
  vv?.removeEventListener('scroll', handleScrollOrTouch);
  window.removeEventListener('resize', handleViewportResize);
  window.removeEventListener('orientationchange', handleViewportResize);
  window.removeEventListener('scroll', handleScrollOrTouch);
  document.removeEventListener('focusout', handleFocusOut);
  document.removeEventListener('touchend', handleScrollOrTouch);
}

/** Fuerza la re-evaluación inmediata del teclado virtual y re-chequeos tras la animación de cierre. */
export function recheckVirtualKeyboard(): void {
  if (typeof window === 'undefined') return;
  runCheck();
  scheduleCheck(true);
}

export function getVirtualKeyboardOpen(): boolean {
  if (typeof window === 'undefined') return false;
  if (!listenersAttached && baselineState === null) {
    runCheck();
  }
  return isOpen;
}

export function subscribeVirtualKeyboard(listener: () => void): () => void {
  listeners.add(listener);
  attachListeners();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      detachListeners();
    }
  };
}
