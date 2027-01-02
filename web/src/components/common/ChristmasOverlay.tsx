import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';

export const CHRISTMAS_STORAGE_KEY = 'refill_christmas_fx';
const CHRISTMAS_EVENT = 'refill:christmas-fx-change';

const BULB_PALETTE = [
  { color: '#f43f5e', shadow: '0 0 7px rgba(244, 63, 94, 0.85)', isIce: false },
  { color: '#fbbf24', shadow: '0 0 7px rgba(251, 191, 36, 0.85)', isIce: false },
  { color: '#34d399', shadow: '0 0 7px rgba(52, 211, 153, 0.85)', isIce: false },
  { color: '#e0f2fe', shadow: '0 0 7px rgba(224, 242, 254, 0.9)', isIce: true },
] as const;

const BULB_INDICES = Array.from({ length: 24 }, (_, idx) => idx);

/**
 * Interruptor maestro del modo Navidad.
 * Mantener en `false` fuera de temporada; cambiar a `true` en diciembre
 * (o definir `VITE_CHRISTMAS_MODE=true` en el build) para reactivarlo.
 */
export const CHRISTMAS_MODE_ENABLED = false;

/**
 * Determina si la temporada navideña está activa por defecto (1 dic – 7 ene)
 * cuando `CHRISTMAS_MODE_ENABLED` es `true`, o mediante override explícito
 * en `VITE_CHRISTMAS_MODE`.
 */
export function isChristmasSeason(date = new Date()): boolean {
  const override = import.meta.env.VITE_CHRISTMAS_MODE;
  if (override === 'true') return true;
  if (override === 'false') return false;
  if (!CHRISTMAS_MODE_ENABLED) return false;

  const month = date.getMonth();
  const day = date.getDate();
  return month === 11 || (month === 0 && day <= 7);
}

function readChristmasPreference(): boolean {
  if (!isChristmasSeason()) return false;
  if (typeof window === 'undefined') return true;

  try {
    const stored = window.localStorage.getItem(CHRISTMAS_STORAGE_KEY);
    if (stored === '1' || stored === 'true') return true;
    if (stored === '0' || stored === 'false') return false;
  } catch {
    // localStorage no disponible (modo privado estricto / SSR)
  }
  return true;
}

export function useChristmasFx() {
  const [enabled, setEnabledState] = useState<boolean>(() => readChristmasPreference());

  useEffect(() => {
    const sync = () => setEnabledState(readChristmasPreference());
    const onStorage = (e: StorageEvent) => {
      if (e.key === CHRISTMAS_STORAGE_KEY || e.key === null) sync();
    };

    window.addEventListener(CHRISTMAS_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(CHRISTMAS_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setEnabled = useCallback((next: boolean) => {
    if (!isChristmasSeason()) {
      setEnabledState(false);
      return;
    }
    setEnabledState(next);
    try {
      window.localStorage.setItem(CHRISTMAS_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // Ignorar errores de almacenamiento
    }
    window.dispatchEvent(new CustomEvent(CHRISTMAS_EVENT));
  }, []);

  const toggle = useCallback(() => {
    setEnabled(!readChristmasPreference());
  }, [setEnabled]);

  return { enabled, setEnabled, toggle };
}

export function SantaHatIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="2.5 4 19.5 16"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      {/* Cono rojo del gorro */}
      <path
        d="M4.5 16.5C5.2 10.2 9.4 5.5 15.8 4.4C17.3 4.1 18.8 4.9 19.6 6.2C17.4 6.5 16.5 8.1 17.6 10.7L18.4 16.5H4.5Z"
        fill="#ef4444"
      />
      {/* Sombra sutil */}
      <path
        d="M11.5 16.5C12.2 11.4 14.3 7.6 17.6 5.6C18.5 5.8 19.2 6.4 19.6 7.1C17.7 7.6 16.9 9.1 17.8 11.2L18.4 16.5H11.5Z"
        fill="#dc2626"
        opacity="0.65"
      />
      {/* Pompón */}
      <circle cx="19.3" cy="6.6" r="2.2" fill="#f8fafc" />
      {/* Borde de felpa */}
      <rect x="3" y="15.3" width="16.8" height="4.2" rx="2.1" fill="#f8fafc" />
    </svg>
  );
}

interface SnowflakeParticle {
  x: number;
  y: number;
  radius: number;
  speedY: number;
  driftAmp: number;
  driftFreq: number;
  phase: number;
  alpha: number;
  tintIndex: 0 | 1;
}

const SIZE_TIERS = [
  { minR: 1.2, maxR: 1.8, minSpeed: 18, maxSpeed: 28 },
  { minR: 2.0, maxR: 2.8, minSpeed: 28, maxSpeed: 42 },
  { minR: 3.0, maxR: 3.7, minSpeed: 40, maxSpeed: 56 },
] as const;

function createFlake(width: number, height: number, randomY: boolean): SnowflakeParticle {
  const tierRoll = Math.random();
  const tier = tierRoll < 0.45 ? SIZE_TIERS[0] : tierRoll < 0.85 ? SIZE_TIERS[1] : SIZE_TIERS[2];
  const radius = tier.minR + Math.random() * (tier.maxR - tier.minR);
  const speedY = tier.minSpeed + Math.random() * (tier.maxSpeed - tier.minSpeed);

  return {
    x: Math.random() * width,
    y: randomY ? Math.random() * height : -radius * 2,
    radius,
    speedY,
    driftAmp: 8 + Math.random() * 14,
    driftFreq: 0.45 + Math.random() * 0.65,
    phase: Math.random() * Math.PI * 2,
    alpha: Math.random(),
    tintIndex: Math.random() < 0.65 ? 0 : 1,
  };
}

function getIsLightTheme(): boolean {
  if (typeof document === 'undefined') return false;
  return document.documentElement.getAttribute('data-theme') === 'light';
}

export function ChristmasOverlay() {
  const location = useLocation();
  const { enabled } = useChristmasFx();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isLightRef = useRef<boolean>(getIsLightTheme());

  const isAdminRoute = location.pathname.startsWith('/admin');
  const shouldRender = enabled && !isAdminRoute;

  useEffect(() => {
    if (!shouldRender) return;

    const root = document.documentElement;
    isLightRef.current = getIsLightTheme();

    const observer = new MutationObserver(() => {
      isLightRef.current = getIsLightTheme();
    });
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });

    const canvas = canvasRef.current;
    if (!canvas) {
      return () => observer.disconnect();
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return () => observer.disconnect();
    }

    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reducedMotion = motionQuery.matches;
    let width = window.innerWidth;
    let height = window.innerHeight;
    let flakes: SnowflakeParticle[] = [];
    let rafId: number | null = null;
    let lastTime = 0;
    let elapsed = 0;

    const syncCanvasSize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const targetCount = width < 768 ? 35 : 65;
      if (flakes.length < targetCount) {
        while (flakes.length < targetCount) {
          flakes.push(createFlake(width, height, true));
        }
      } else if (flakes.length > targetCount) {
        flakes = flakes.slice(0, targetCount);
      }
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const renderFrame = (now: number) => {
      if (document.hidden || reducedMotion) {
        rafId = null;
        return;
      }

      if (!lastTime) lastTime = now;
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;
      elapsed += dt;

      ctx.clearRect(0, 0, width, height);
      const isLight = isLightRef.current;

      for (let i = 0; i < flakes.length; i += 1) {
        const flake = flakes[i];
        flake.y += flake.speedY * dt;
        const xOffset = Math.sin(elapsed * flake.driftFreq + flake.phase) * flake.driftAmp * dt;
        flake.x += xOffset;

        if (flake.y - flake.radius > height) {
          flakes[i] = createFlake(width, height, false);
          continue;
        }
        if (flake.x < -flake.radius * 2) flake.x = width + flake.radius;
        else if (flake.x > width + flake.radius * 2) flake.x = -flake.radius;

        const alpha = isLight
          ? 0.35 + flake.alpha * 0.27
          : 0.55 + flake.alpha * 0.3;

        ctx.fillStyle = isLight
          ? flake.tintIndex === 0
            ? `rgba(96, 165, 250, ${alpha.toFixed(2)})`
            : `rgba(100, 116, 139, ${alpha.toFixed(2)})`
          : flake.tintIndex === 0
            ? `rgba(255, 255, 255, ${alpha.toFixed(2)})`
            : `rgba(224, 242, 254, ${alpha.toFixed(2)})`;

        ctx.beginPath();
        ctx.arc(flake.x, flake.y, flake.radius, 0, Math.PI * 2);
        ctx.fill();
      }

      rafId = window.requestAnimationFrame(renderFrame);
    };

    const startLoop = () => {
      if (reducedMotion || document.hidden || rafId !== null) return;
      lastTime = 0;
      rafId = window.requestAnimationFrame(renderFrame);
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startLoop();
      }
    };

    const handleMotionChange = (e: MediaQueryListEvent) => {
      reducedMotion = e.matches;
      if (reducedMotion) {
        stopLoop();
        ctx.clearRect(0, 0, width, height);
      } else {
        startLoop();
      }
    };

    syncCanvasSize();
    if (!reducedMotion && !document.hidden) {
      startLoop();
    }

    window.addEventListener('resize', syncCanvasSize, { passive: true });
    document.addEventListener('visibilitychange', handleVisibility);
    motionQuery.addEventListener('change', handleMotionChange);

    return () => {
      stopLoop();
      observer.disconnect();
      window.removeEventListener('resize', syncCanvasSize);
      document.removeEventListener('visibilitychange', handleVisibility);
      motionQuery.removeEventListener('change', handleMotionChange);
    };
  }, [shouldRender]);

  if (!shouldRender) return null;

  return (
    <>
      {/* Guirnalda LED minimalista en el borde superior (debajo de modales/drawers z-50) */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 top-0 z-[41] h-2.5 overflow-hidden"
      >
        <div className="h-px w-full bg-slate-400/25" />
        <div className="mx-auto flex max-w-7xl items-start justify-between px-3">
          {BULB_INDICES.map((idx) => {
            const bulb = BULB_PALETTE[idx % BULB_PALETTE.length];
            const hideOnMobile = idx % 2 === 1 ? 'hidden sm:block' : 'block';
            return (
              <span
                key={idx}
                className={`christmas-bulb ${bulb.isIce ? 'christmas-bulb-ice ' : ''}${hideOnMobile} h-1.5 w-1.5 rounded-full`}
                style={{
                  backgroundColor: bulb.color,
                  boxShadow: bulb.shadow,
                  animationDelay: `${((idx % 4) * 0.45).toFixed(2)}s`,
                }}
              />
            );
          })}
        </div>
      </div>

      {/* Nieve suave sobre canvas fijo */}
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-30"
      />
    </>
  );
}
