import { loadFont as loadSpaceGrotesk } from '@remotion/google-fonts/SpaceGrotesk';
import { loadFont as loadOutfit } from '@remotion/google-fonts/Outfit';

export const spaceGrotesk = loadSpaceGrotesk('normal', {
  weights: ['600', '700'],
  subsets: ['latin'],
});

export const outfit = loadOutfit('normal', {
  weights: ['500', '700', '800'],
  subsets: ['latin'],
});

/** Paleta estricta: únicamente negro, rojo puro y blanco. */
export const PALETTE = {
  black: '#000000',
  red: '#FF0000',
  white: '#FFFFFF',
  redSoft: 'rgba(255, 0, 0, 0.16)',
  redBorder: 'rgba(255, 0, 0, 0.55)',
  whiteMuted: 'rgba(255, 255, 255, 0.78)',
  whiteFaint: 'rgba(255, 255, 255, 0.14)',
  whiteSubtle: 'rgba(255, 255, 255, 0.06)',
} as const;

export const VIDEO_CONFIG = {
  width: 1080,
  height: 1920,
  fps: 30,
  defaultDurationSeconds: 21,
  defaultDurationInFrames: 630,
  domain: 'recargasrefillstore.com',
  brandName: 'REFILL STORE',
} as const;

/**
 * Tiempos base (en segundos y cuadros a 30 fps) sincronizables con locución edge-tts.
 * Si el audio cambia de duración, las escenas escalan proporcionalmente desde `totalFrames`.
 */
export const SCENE_FRAMES = {
  hook: { start: 0, duration: 120 }, // 0:00 - 0:04
  solution: { start: 120, duration: 210 }, // 0:04 - 0:11
  trust: { start: 330, duration: 180 }, // 0:11 - 0:17
  cta: { start: 510, duration: 120 }, // 0:17 - 0:21
} as const;

export const SAFE_BOUNDS = {
  paddingX: 72,
  topSafe: 140,
  bottomSafe: 160,
} as const;

export const FIRM_SPRING = {
  damping: 20,
  stiffness: 190,
  mass: 0.85,
} as const;

export function getScaledSceneTimings(totalFrames: number) {
  const baseTotal = VIDEO_CONFIG.defaultDurationInFrames;
  const ratio = totalFrames / baseTotal;

  const hookDuration = Math.round(SCENE_FRAMES.hook.duration * ratio);
  const solutionDuration = Math.round(SCENE_FRAMES.solution.duration * ratio);
  const trustDuration = Math.round(SCENE_FRAMES.trust.duration * ratio);
  const ctaStart = hookDuration + solutionDuration + trustDuration;
  const ctaDuration = Math.max(60, totalFrames - ctaStart);

  return {
    hook: { start: 0, duration: hookDuration },
    solution: { start: hookDuration, duration: solutionDuration },
    trust: { start: hookDuration + solutionDuration, duration: trustDuration },
    cta: { start: ctaStart, duration: ctaDuration },
  };
}
