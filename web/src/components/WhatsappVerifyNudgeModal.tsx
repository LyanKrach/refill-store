import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '@/providers/AuthProvider';
import { useBodyScrollLock } from '@/hooks/useBodyScrollLock';
import { ROUTES } from '@/lib/constants';

export const WA_NUDGE_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
const SHOW_DELAY_MS = 2800;

export const EXCLUDED_NUDGE_PREFIXES = [
  '/admin',
  '/cuenta',
  '/login',
  '/entrar',
  '/registro',
  '/register',
  '/checkout',
  '/comprar',
  '/carrito',
  '/orden',
  '/pago',
  '/auth/action',
] as const;

interface NudgeStorageState {
  snoozeUntil?: number;
  dismissedForever?: boolean;
}

export function waNudgeStorageKey(uid: string): string {
  return `refill_wa_nudge_v1_${uid}`;
}

export function isExcludedNudgePath(pathname: string): boolean {
  const normalized = pathname.toLowerCase();
  return EXCLUDED_NUDGE_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}

function readNudgeState(uid: string): NudgeStorageState {
  try {
    const raw = window.localStorage.getItem(waNudgeStorageKey(uid));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as NudgeStorageState;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeNudgeState(uid: string, state: NudgeStorageState): void {
  try {
    window.localStorage.setItem(waNudgeStorageKey(uid), JSON.stringify(state));
  } catch {
    // Silencioso si localStorage no está disponible (modo privado / cuota).
  }
}

function isSuppressedByStorage(uid: string, nowMs = Date.now()): boolean {
  const state = readNudgeState(uid);
  if (state.dismissedForever === true) return true;
  if (typeof state.snoozeUntil === 'number' && state.snoozeUntil > nowMs) return true;
  return false;
}

const BENEFITS = [
  {
    key: 'orders',
    title: 'Pedidos unificados',
    description: 'tus compras por WhatsApp y puntos se suman solos a tu perfil.',
    icon: (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="h-4 w-4 text-white"
        aria-hidden="true"
      >
        <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" />
        <path d="M4 7.5 12 12l8-4.5" />
        <path d="M12 12v9" />
      </svg>
    ),
  },
  {
    key: 'security',
    title: 'Cuenta blindada',
    description: 'evita suplantaciones y asegura el control exclusivo de tu número.',
    icon: (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="h-4 w-4 text-white"
        aria-hidden="true"
      >
        <path d="M12 3 5 6v6c0 4.6 3.1 8.5 7 9.8 3.9-1.3 7-5.2 7-9.8V6l-7-3Z" />
        <path d="m9.2 12.2 2 2 3.8-4" />
      </svg>
    ),
  },
  {
    key: 'support',
    title: 'Atención prioritaria',
    description: 'te avisamos directo si alguna recarga necesita confirmación.',
    icon: (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="h-4 w-4 text-white"
        aria-hidden="true"
      >
        <path d="M21 12a8.5 8.5 0 0 1-12.5 7.5L4 20.5l1.2-4.2A8.5 8.5 0 1 1 21 12Z" />
        <path d="M9.5 12h.01" />
        <path d="M12 12h.01" />
        <path d="M14.5 12h.01" />
      </svg>
    ),
  },
] as const;

export function WhatsappVerifyNudgeModal() {
  const { user, me, loading, profileLoading } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  const [open, setOpen] = useState(false);
  const [suppressionVersion, setSuppressionVersion] = useState(0);
  const skipScrollRestoreRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  const titleId = useId();
  const descId = useId();
  const sheenClipId = useId().replace(/:/g, '');

  const uid = user?.uid ?? null;
  const phoneVerified = me?.profile?.phoneVerified === true;
  const isExcluded = isExcludedNudgePath(location.pathname);

  useBodyScrollLock(open, {
    skipRestore: () => skipScrollRestoreRef.current,
  });

  const dismissSnooze = useCallback(() => {
    if (uid) {
      writeNudgeState(uid, { snoozeUntil: Date.now() + WA_NUDGE_SNOOZE_MS });
      setSuppressionVersion((v) => v + 1);
    }
    skipScrollRestoreRef.current = false;
    setOpen(false);
  }, [uid]);

  const dismissForever = useCallback(() => {
    if (uid) {
      writeNudgeState(uid, { dismissedForever: true });
      setSuppressionVersion((v) => v + 1);
    }
    skipScrollRestoreRef.current = false;
    setOpen(false);
  }, [uid]);

  const handleLinkWhatsapp = useCallback(() => {
    skipScrollRestoreRef.current = true;
    setOpen(false);
    navigate(`${ROUTES.account}?verifyWhatsapp=1`);
  }, [navigate]);

  // Cierre inmediato si el usuario verifica su teléfono, cierra sesión o entra a una ruta excluida.
  useEffect(() => {
    if (!open) return;
    if (!uid || !me?.profile || phoneVerified || isExcluded) {
      skipScrollRestoreRef.current = isExcluded;
      setOpen(false);
    }
  }, [open, uid, me?.profile, phoneVerified, isExcluded]);

  // Retraso de 2800ms y verificación de que no exista otro diálogo abierto.
  useEffect(() => {
    if (open) return;
    if (loading || profileLoading || !uid || !me?.profile) return;
    if (phoneVerified || isExcluded) return;
    if (isSuppressedByStorage(uid)) return;

    const timer = window.setTimeout(() => {
      if (isSuppressedByStorage(uid)) return;
      if (document.querySelector('[role="dialog"]')) return;
      skipScrollRestoreRef.current = false;
      setOpen(true);
    }, SHOW_DELAY_MS);

    return () => window.clearTimeout(timer);
  }, [
    open,
    loading,
    profileLoading,
    uid,
    me?.profile,
    phoneVerified,
    isExcluded,
    location.pathname,
    suppressionVersion,
  ]);

  // Accesibilidad: Escape para cerrar (snooze 7 días) y foco inicial en el diálogo.
  useEffect(() => {
    if (!open) return;
    dialogRef.current?.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dismissSnooze();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, dismissSnooze]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="wa-nudge-backdrop fixed inset-0 z-[70] flex items-end justify-center bg-black/75 backdrop-blur-md sm:items-center sm:p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) dismissSnooze();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        data-surface="dark"
        className="wa-nudge-card relative w-full overflow-hidden rounded-t-3xl border border-white/10 bg-[#000000] px-5 pb-6 pt-3 text-white shadow-[0_24px_80px_rgba(0,0,0,0.85),0_0_0_1px_rgba(255,255,255,0.04)] outline-none sm:max-w-md sm:rounded-3xl sm:px-6 sm:pb-6 sm:pt-5"
      >
        {/* Línea luminosa superior */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[#FF0000]/70 to-transparent"
        />

        {/* Barra decorativa inferior en móvil (bottom-sheet) */}
        <div
          aria-hidden="true"
          className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20 sm:hidden"
        />

        {/* Botón cerrar */}
        <button
          type="button"
          onClick={dismissSnooze}
          aria-label="Cerrar"
          className="absolute right-4 top-4 z-10 flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-white/5 text-white/70 transition hover:border-white/20 hover:bg-white/10 hover:text-white"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-4 w-4"
            aria-hidden="true"
          >
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>

        {/* Escenario de ilustración SVG + CSS keyframes */}
        <div className="relative mx-auto flex h-28 w-28 items-center justify-center">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -inset-4 m-auto rounded-full"
            style={{
              background:
                'radial-gradient(circle, rgba(255,0,0,0.24) 0%, rgba(255,0,0,0.06) 46%, transparent 72%)',
            }}
          />

          {/* Anillos radar concéntricos desfasados */}
          <span
            aria-hidden="true"
            className="wa-nudge-radar-ring pointer-events-none absolute inset-0 m-auto h-20 w-20 rounded-full border border-[#FF0000]/55"
          />
          <span
            aria-hidden="true"
            className="wa-nudge-radar-ring-delay pointer-events-none absolute inset-0 m-auto h-20 w-20 rounded-full border border-[#FF0000]/45"
          />

          {/* Órbita fina con punto rojo */}
          <div
            aria-hidden="true"
            className="wa-nudge-orbit pointer-events-none absolute inset-0 m-auto h-24 w-24 rounded-full border border-white/10"
          >
            <span className="absolute -top-1 left-1/2 h-2 w-2 -translate-x-1/2 rounded-full bg-[#FF0000] shadow-[0_0_10px_rgba(255,0,0,0.85)]" />
          </div>

          {/* Escudo flotante SVG */}
          <div className="wa-nudge-float relative z-10 flex items-center justify-center">
            <svg
              viewBox="0 0 112 112"
              className="h-24 w-24 overflow-visible"
              style={{ filter: 'drop-shadow(0 10px 24px rgba(255, 0, 0, 0.24))' }}
              aria-hidden="true"
            >
              <defs>
                <clipPath id={sheenClipId}>
                  <path d="M56 12 24 25v27c0 21.8 13.7 39.2 32 45.8 18.3-6.6 32-24 32-45.8V25L56 12Z" />
                </clipPath>
              </defs>

              {/* Cuerpo del escudo */}
              <path
                d="M56 12 24 25v27c0 21.8 13.7 39.2 32 45.8 18.3-6.6 32-24 32-45.8V25L56 12Z"
                fill="#000000"
                stroke="#FFFFFF"
                strokeOpacity="0.9"
                strokeWidth="1.6"
                strokeLinejoin="round"
              />

              {/* Destello especular diagonal */}
              <g clipPath={`url(#${sheenClipId})`}>
                <rect
                  className="wa-nudge-sheen"
                  x="0"
                  y="-20"
                  width="18"
                  height="152"
                  fill="#FFFFFF"
                  fillOpacity="0.55"
                />
              </g>

              {/* Silueta blanca: burbuja de chat + teléfono */}
              <path
                d="M56 32c-11.2 0-20.3 8.4-20.3 18.8 0 3.7 1.2 7.2 3.2 10.1L36.5 72l11.6-2.4c2.4.9 5.1 1.4 7.9 1.4 11.2 0 20.3-8.4 20.3-18.8C76.3 40.4 67.2 32 56 32Z"
                fill="none"
                stroke="#FFFFFF"
                strokeWidth="2.1"
                strokeLinejoin="round"
              />
              <path
                d="M49.6 43.2c.6-.5 1.5-.4 2 .2l2 2.4c.4.5.4 1.3 0 1.8l-1.1 1.3c1.1 2.2 2.9 4 5.1 5.1l1.3-1.1c.5-.4 1.3-.4 1.8 0l2.4 2c.6.5.7 1.4.2 2l-1.1 1.4c-.7.9-1.9 1.2-3 .8-4.7-1.6-8.9-5.8-10.5-10.5-.4-1.1-.1-2.3.8-3l1.1-1.4Z"
                fill="#FFFFFF"
              />

              {/* Badge circular rojo con check blanco */}
              <g className="wa-nudge-check-badge">
                <circle cx="82" cy="80" r="14" fill="#FF0000" stroke="#000000" strokeWidth="2.5" />
                <path
                  d="m76 80.2 4 4 8.2-8.4"
                  fill="none"
                  stroke="#FFFFFF"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </g>
            </svg>
          </div>
        </div>

        {/* Micro-pill */}
        <div className="mt-1 flex justify-center">
          <span className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-3 py-1 text-[10px] font-semibold tracking-[0.14em] text-white/70">
            <span className="wa-nudge-dot-pulse h-1.5 w-1.5 rounded-full bg-[#FF0000]" />
            SEGURIDAD Y BENEFICIOS
          </span>
        </div>

        {/* Título y subtítulo */}
        <div className="mt-3 text-center">
          <h2 id={titleId} className="text-xl font-bold tracking-tight text-white">
            Verifica tu WhatsApp en 1 toque
          </h2>
          <p id={descId} className="mt-1.5 text-sm leading-relaxed text-white/70">
            Protege tu cuenta y une automáticamente tus recargas del bot con tu historial y tus
            puntos.
          </p>
        </div>

        {/* Beneficios */}
        <ul className="mt-4 space-y-2.5">
          {BENEFITS.map((item) => (
            <li
              key={item.key}
              className="flex items-start gap-3 rounded-2xl border border-white/10 bg-white/5 px-3.5 py-2.5"
            >
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/5">
                {item.icon}
              </span>
              <p className="text-xs leading-relaxed text-white/70">
                <strong className="font-semibold text-white">{item.title}:</strong>{' '}
                {item.description}
              </p>
            </li>
          ))}
        </ul>

        {/* Acciones */}
        <div className="mt-5 flex flex-col gap-2">
          <button
            type="button"
            onClick={handleLinkWhatsapp}
            className="wa-nudge-cta relative w-full overflow-hidden rounded-2xl bg-[#FF0000] px-4 py-3 text-sm font-semibold text-white shadow-[0_8px_24px_rgba(255,0,0,0.28)] transition hover:bg-[#E60000] active:scale-[0.99]"
          >
            <span className="relative z-10">Vincular con WhatsApp</span>
          </button>

          <button
            type="button"
            onClick={dismissSnooze}
            className="w-full rounded-xl py-2 text-sm font-medium text-white/70 transition hover:bg-white/5 hover:text-white"
          >
            Ahora no
          </button>

          <button
            type="button"
            onClick={dismissForever}
            className="mx-auto mt-0.5 w-fit text-xs text-white/40 transition hover:text-white/70"
          >
            No volver a mostrar
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
