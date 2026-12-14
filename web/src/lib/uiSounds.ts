/**
 * Sonidos ligeros de interfaz con Web Audio API (sin archivos de audio).
 *
 * El AudioContext se crea de forma perezosa tras la primera interacción del
 * usuario para respetar la política de autoplay de los navegadores.
 */
const STORAGE_KEY = 'refill_ui_sound_enabled_v1';

type AudioContextCtor = typeof AudioContext;
type WindowWithWebkitAudio = Window & { webkitAudioContext?: AudioContextCtor };

let audioContext: AudioContext | null = null;

export function isUiSoundEnabled(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setUiSoundEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Sin localStorage el ajuste dura sólo la sesión actual.
  }
  if (enabled) ensureAudioContext();
}

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  return window.AudioContext ?? (window as WindowWithWebkitAudio).webkitAudioContext ?? null;
}

function ensureAudioContext(): AudioContext | null {
  if (audioContext) return audioContext;
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  try {
    audioContext = new Ctor();
  } catch {
    audioContext = null;
  }
  return audioContext;
}

/** Prepara el AudioContext cuando el usuario interactúa por primera vez. */
export function unlockUiAudio(): void {
  if (!isUiSoundEnabled()) return;
  const ctx = ensureAudioContext();
  if (ctx && ctx.state === 'suspended') {
    void ctx.resume().catch(() => undefined);
  }
}

/** Pop/blip corto y sutil para selecciones de paquetes y categorías. */
export function playUiPop(): void {
  if (!isUiSoundEnabled()) return;
  const ctx = ensureAudioContext();
  if (!ctx) return;

  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => undefined);
  }

  const now = ctx.currentTime;
  const oscillator = ctx.createOscillator();
  const gain = ctx.createGain();

  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(620, now);
  oscillator.frequency.exponentialRampToValueAtTime(860, now + 0.055);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.045, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.085);

  oscillator.connect(gain);
  gain.connect(ctx.destination);
  oscillator.start(now);
  oscillator.stop(now + 0.1);
}
