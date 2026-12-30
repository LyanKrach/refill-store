import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Check, Loader2, ShieldCheck } from 'lucide-react';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { BrandMark } from '@/components/common/Brand';
import { formatBs, formatUsd, isBinancePay, isUsdPaymentMethod } from '@/lib/format';
import { describeOrderItem } from '@/lib/orderItem';
import { cn } from '@/lib/utils';
import type { Order, OrderStatus, PaymentInstructions } from '@/types/models';

export const PROCESSING_COMPLETION_HOLD_MS = 450;

/**
 * Lleva la ventana al tope de inmediato y repite en `requestAnimationFrame`
 * para imponerse al desbloqueo de `overflow`, al `scroll-behavior: smooth`
 * global de `html` y al layout en móvil/Android Chrome.
 */
export function scrollPageToTop(): () => void {
  if (typeof window === 'undefined') return () => {};

  const apply = () => {
    try {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
    } catch {
      window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    }
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    if (document.scrollingElement) {
      document.scrollingElement.scrollTop = 0;
    }
  };

  apply();
  let raf2 = 0;
  const raf1 = window.requestAnimationFrame(() => {
    apply();
    raf2 = window.requestAnimationFrame(apply);
  });

  return () => {
    window.cancelAnimationFrame(raf1);
    if (raf2) window.cancelAnimationFrame(raf2);
  };
}
const STEP_TWO_DELAY_MS = 2500;
const STEP_THREE_DELAY_MS = 6000;

export type ProcessingStepState = 'pending' | 'active' | 'done';

const INTERRUPT_STATUSES = new Set([
  'in_review',
  'failed',
  'payment_rejected',
  'cancelled',
  'expired',
  'refunded',
  'en_revision',
  'revision_manual',
  'rechazado',
  'pago_rechazado',
  'fallida',
  'fallido',
  'cancelada',
  'cancelado',
  'expirada',
  'expirado',
  'reembolsada',
  'reembolsado',
]);

const COMPLETED_STATUSES = new Set([
  'completed',
  'awaiting_manual',
  'completada',
  'completado',
]);

export function normalizeProcessingStatus(status?: string | null): string {
  return (status ?? '').trim().toLowerCase();
}

export function isProcessingInterruptStatus(status?: string | null): boolean {
  return INTERRUPT_STATUSES.has(normalizeProcessingStatus(status));
}

export function isProcessingCompletedStatus(status?: string | null): boolean {
  return COMPLETED_STATUSES.has(normalizeProcessingStatus(status));
}

/**
 * Mapea el estado real de la orden (inglés interno o alias en español) al
 * índice de etapa del stepper vertical (0..3).
 */
export function resolveProcessingStageFromStatus(status?: string | null): number {
  const clean = normalizeProcessingStatus(status);
  if (!clean) return 0;
  if (COMPLETED_STATUSES.has(clean)) return 3;
  if (clean === 'dispatching' || clean === 'despachando' || clean.startsWith('despachando_')) {
    return 2;
  }
  if (clean === 'paid' || clean === 'pagado' || clean === 'pagada') {
    return 1;
  }
  return 0;
}

export interface ProcessingStepItem {
  id: string;
  title: string;
  subtitle: string;
  state: ProcessingStepState;
}

export function buildProcessingSteps({
  activeStage,
  completed,
  method,
  packageName,
  isManual,
  isWalletTopup,
}: {
  activeStage: number;
  completed: boolean;
  method?: string | null;
  packageName: string;
  isManual: boolean;
  isWalletTopup: boolean;
}): ProcessingStepItem[] {
  const cleanMethod = (method ?? '').trim().toLowerCase();
  const verifySubtitle =
    cleanMethod === 'binance_pay' || cleanMethod === 'binance'
      ? 'Validando orden en Binance Pay...'
      : cleanMethod === 'wallet' || cleanMethod === 'refillcoins'
        ? 'Aplicando RefillCoins...'
        : 'Consultando con el banco...';

  const packageSubtitle = packageName
    ? `Preparando ${packageName}...`
    : 'Preparando tu paquete...';

  const sendSubtitle = isWalletTopup
    ? 'Acreditando RefillCoins en tu cuenta...'
    : isManual
      ? 'Registrando en cola de entrega...'
      : 'Despachando a tu cuenta...';

  const confirmSubtitle = completed
    ? isWalletTopup
      ? '¡RefillCoins acreditadas!'
      : isManual
        ? 'Pago confirmado, en cola de entrega.'
        : '¡Recarga completada!'
    : activeStage === 3
      ? 'Confirmando entrega final...'
      : 'Confirmación y comprobante.';

  const defs = [
    { id: 'verify', title: 'Verificando pago', subtitle: verifySubtitle },
    { id: 'prepare', title: 'Buscando paquete', subtitle: packageSubtitle },
    { id: 'send', title: 'Enviando recarga', subtitle: sendSubtitle },
    { id: 'confirm', title: 'Confirmando entrega', subtitle: confirmSubtitle },
  ];

  return defs.map((def, idx) => {
    let state: ProcessingStepState = 'pending';
    if (completed || idx < activeStage) state = 'done';
    else if (idx === activeStage) state = 'active';
    return { ...def, state };
  });
}

export function formatOverlayAmount({
  method,
  amountUsd,
  amountBs,
  totalUsd,
  walletAppliedUsd,
  amountDueUsd,
}: {
  method?: string | null;
  amountUsd?: number | null;
  amountBs?: number | null;
  totalUsd?: number | null;
  walletAppliedUsd?: number | null;
  amountDueUsd?: number | null;
}): string {
  const cleanMethod = (method ?? '').trim().toLowerCase();
  const displayUsd = amountUsd ?? totalUsd ?? 0;

  if (cleanMethod === 'wallet' || cleanMethod === 'refillcoins') {
    return `${formatUsd(displayUsd)} USD`;
  }
  if (isBinancePay({ payment: { method: cleanMethod } })) {
    return `${formatUsd(displayUsd)} USDT`;
  }
  if (
    isUsdPaymentMethod({
      payment: { method: cleanMethod },
      pricing: { totalUsd: totalUsd ?? displayUsd, walletAppliedUsd, amountDueUsd },
    })
  ) {
    return `${formatUsd(displayUsd)} USD`;
  }
  return formatBs(amountBs ?? 0);
}

export interface OrderProcessingOverlayProps {
  open: boolean;
  order?: Order | null;
  payment?: PaymentInstructions | null;
  /** Sobrescribe el método cuando el cliente paga con RefillCoins al 100%. */
  methodOverride?: string | null;
  /** Estado explícito de la orden (ej. al recibir respuesta del POST antes de cerrar). */
  statusOverride?: OrderStatus | string | null;
  /** Etiqueta de paquete personalizada (ej. recarga de RefillCoins). */
  packageLabel?: string;
  /** Indica si la orden es de recarga de billetera (RefillCoins). */
  isWalletTopup?: boolean;
  /** Se dispara inmediatamente si el listener detecta revisión manual o error. */
  onInterrupt?: (status: string) => void;
}

/**
 * Overlay dinámico a pantalla completa mientras se verifica el pago y despacha
 * la orden. Bloquea doble clic, scroll y navegación accidental con Escape.
 */
export function OrderProcessingOverlay({
  open,
  order,
  payment,
  methodOverride,
  statusOverride,
  packageLabel,
  isWalletTopup = false,
  onInterrupt,
}: OrderProcessingOverlayProps) {
  const prefersReducedMotion = useReducedMotion();
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const [timerStage, setTimerStage] = useState(0);
  const interruptedRef = useRef(false);
  const wasCompletedRef = useRef(false);

  const orderId = order?.id;

  // Reinicia timers y estado en vivo cada vez que se abre el overlay.
  useEffect(() => {
    if (!open) {
      setTimerStage(0);
      setLiveStatus(null);
      interruptedRef.current = false;
      return undefined;
    }

    const t1 = window.setTimeout(() => {
      setTimerStage((current) => Math.max(current, 1));
    }, STEP_TWO_DELAY_MS);

    const t2 = window.setTimeout(() => {
      setTimerStage((current) => Math.max(current, 2));
    }, STEP_THREE_DELAY_MS);

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [open, orderId]);

  // Bloquea scroll y tecla Escape mientras el overlay está visible.
  // Si se cierra o desmonta tras completar la orden, libera `overflow` sin
  // restaurar un `scrollY` viejo del formulario de pago y lleva el scroll arriba.
  useEffect(() => {
    if (!open) return undefined;
    wasCompletedRef.current = false;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      const completed = wasCompletedRef.current;
      wasCompletedRef.current = false;
      document.body.style.overflow = completed ? '' : prevOverflow;
      window.removeEventListener('keydown', onKeyDown, true);
      if (completed) {
        if (
          document.activeElement instanceof HTMLElement &&
          document.activeElement !== document.body
        ) {
          document.activeElement.blur();
        }
        scrollPageToTop();
      }
    };
  }, [open]);

  // Escucha `orders/{id}` en vivo aunque la orden aún esté en `awaiting_payment`
  // al pulsar el botón, para saltar al instante cuando cambie en el servidor.
  useEffect(() => {
    if (!open || !orderId) return undefined;

    const unsubscribe = onSnapshot(
      doc(db, 'orders', orderId),
      (snapshot) => {
        if (!snapshot.exists()) return;
        const nextStatus = (snapshot.data()?.status as string | undefined) ?? null;
        if (nextStatus) setLiveStatus(nextStatus);
      },
      () => {
        // Sin permisos o sin red: el avance continúa con la respuesta del POST y timers prudentes.
      }
    );

    return unsubscribe;
  }, [open, orderId]);

  const effectiveStatus = statusOverride ?? liveStatus ?? order?.status ?? 'verifying';
  const isInterrupted = open && isProcessingInterruptStatus(effectiveStatus);
  const isCompleted = open && isProcessingCompletedStatus(effectiveStatus);
  const isManual = order?.fulfillment === 'manual' && !order?.deliveredAccount;

  useEffect(() => {
    if (isCompleted) {
      wasCompletedRef.current = true;
    }
  }, [isCompleted]);

  useEffect(() => {
    if (!isInterrupted || interruptedRef.current) return;
    interruptedRef.current = true;
    onInterrupt?.(effectiveStatus);
  }, [isInterrupted, effectiveStatus, onInterrupt]);

  const statusStage = useMemo(
    () => resolveProcessingStageFromStatus(effectiveStatus),
    [effectiveStatus]
  );

  // Nunca avanza automáticamente a fase 3 ni finge completado sin confirmación real.
  const activeStage = isCompleted ? 3 : Math.min(2, Math.max(timerStage, statusStage));

  const effectiveMethod = methodOverride ?? payment?.method ?? order?.payment?.method ?? 'pagomovil_bdv';
  const packageName =
    packageLabel ?? (order ? describeOrderItem(order) : '');

  const steps = useMemo(
    () =>
      buildProcessingSteps({
        activeStage,
        completed: isCompleted,
        method: effectiveMethod,
        packageName,
        isManual,
        isWalletTopup,
      }),
    [activeStage, isCompleted, effectiveMethod, packageName, isManual, isWalletTopup]
  );

  const amountLabel = useMemo(
    () =>
      formatOverlayAmount({
        method: effectiveMethod,
        amountUsd: payment?.amountUsd ?? order?.pricing?.amountDueUsd ?? order?.pricing?.totalUsd,
        amountBs: payment?.amountBs ?? order?.pricing?.totalBs,
        totalUsd: payment?.totalUsd ?? order?.pricing?.totalUsd,
        walletAppliedUsd: payment?.walletAppliedUsd ?? order?.pricing?.walletAppliedUsd,
        amountDueUsd: order?.pricing?.amountDueUsd,
      }),
    [effectiveMethod, payment, order]
  );

  const rawPlayerId = (order?.steamFriendCode || order?.playerId || '').trim();
  const rawPlayerId2 = (order?.playerId2 || '').trim();
  const playerIdLabel = rawPlayerId
    ? rawPlayerId2 && rawPlayerId2 !== rawPlayerId
      ? `${rawPlayerId} (${rawPlayerId2})`
      : rawPlayerId
    : '';

  const headline = isCompleted
    ? isWalletTopup
      ? '¡RefillCoins acreditadas!'
      : isManual
        ? '¡Pago confirmado!'
        : '¡Recarga completada!'
    : 'Procesando tu orden';

  const subtitle = isCompleted
    ? isWalletTopup
      ? 'Tu saldo ya está disponible.'
      : isManual
        ? 'Tu pedido quedó en cola de entrega.'
        : 'Preparando tu comprobante...'
    : steps[Math.min(activeStage, steps.length - 1)]?.subtitle ?? 'Procesando...';

  const showReassurance = !isCompleted && activeStage >= 2;
  const visible = open && !isInterrupted;

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {visible && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-live="polite"
          aria-busy={!isCompleted}
          aria-label={headline}
          initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: prefersReducedMotion ? 0.12 : 0.22 }}
          className="fixed inset-0 z-[80] flex items-center justify-center overflow-y-auto bg-black/85 p-4 backdrop-blur-md"
        >
          <motion.div
            initial={
              prefersReducedMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.94, y: 12 }
            }
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={
              prefersReducedMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.96, y: 8 }
            }
            transition={{
              duration: prefersReducedMotion ? 0.12 : 0.28,
              ease: [0.16, 1, 0.3, 1],
            }}
            data-surface="dark"
            className="relative w-full min-w-0 max-w-sm overflow-hidden rounded-3xl border border-base-600/90 bg-base-900/95 p-5 shadow-2xl shadow-black/80 sm:p-6"
          >
            {/* Resplandor superior sutil */}
            <div
              aria-hidden
              className={cn(
                'pointer-events-none absolute -top-20 left-1/2 h-40 w-64 -translate-x-1/2 rounded-full blur-3xl transition-colors duration-300',
                isCompleted ? 'bg-emerald-500/25' : 'bg-[#FF0000]/20'
              )}
            />

            {/* Cabecera con logo centrado dentro de anillo giratorio */}
            <div className="relative flex flex-col items-center text-center">
              <div className="relative flex h-24 w-24 items-center justify-center">
                {/* Halo pulsante */}
                <span
                  aria-hidden
                  className={cn(
                    'pointer-events-none absolute inset-1 rounded-full blur-lg transition-colors duration-300',
                    isCompleted
                      ? 'bg-emerald-500/35'
                      : 'animate-pulse-glow bg-[#FF0000]/30 motion-reduce:animate-none'
                  )}
                />
                {/* Anillo exterior giratorio */}
                <span
                  aria-hidden
                  className={cn(
                    'pointer-events-none absolute inset-0 rounded-full border-2 transition-colors duration-300',
                    isCompleted
                      ? 'border-emerald-400/80'
                      : 'animate-spin-slow border-[#FF0000]/20 border-r-[#FF5A52] border-t-[#FF0000] motion-reduce:animate-none'
                  )}
                />
                {/* Anillo interior fino */}
                <span
                  aria-hidden
                  className={cn(
                    'pointer-events-none absolute inset-2 rounded-full border transition-colors duration-300',
                    isCompleted ? 'border-emerald-400/35' : 'border-neon-red/25'
                  )}
                />

                <BrandMark size={50} glow={false} className="relative z-10" />

                {isCompleted && (
                  <motion.span
                    initial={prefersReducedMotion ? { opacity: 0 } : { scale: 0.4, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{ type: 'spring', stiffness: 420, damping: 18 }}
                    className="absolute -bottom-0.5 -right-0.5 z-20 flex h-8 w-8 items-center justify-center rounded-full border-2 border-base-900 bg-emerald-500 text-white shadow-lg"
                  >
                    <Check className="h-4 w-4 stroke-[3]" aria-hidden />
                  </motion.span>
                )}
              </div>

              <h2 className="mt-4 min-w-0 break-words font-display text-lg font-bold text-white">
                {headline}
              </h2>
              <p className="mt-1 min-w-0 break-words text-xs text-slate-300">
                {subtitle}
              </p>
            </div>

            {/* Stepper vertical compacto */}
            <ol className="relative mt-5 space-y-3 rounded-2xl border border-base-700 bg-base-800/75 p-4">
              {steps.map((step, index) => {
                const isLast = index === steps.length - 1;
                const isDone = step.state === 'done';
                const isActive = step.state === 'active';

                return (
                  <li key={step.id} className="relative flex items-start gap-3">
                    {!isLast && (
                      <span
                        aria-hidden
                        className={cn(
                          'absolute left-[11px] top-6 h-[calc(100%+4px)] w-px transition-colors duration-300',
                          isDone ? 'bg-emerald-500/60' : 'bg-base-600'
                        )}
                      />
                    )}
                    <span
                      aria-hidden
                      className={cn(
                        'relative z-10 mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border transition-all duration-300',
                        isDone &&
                          'border-emerald-400/70 bg-emerald-500/20 text-emerald-300',
                        isActive &&
                          'border-[#FF0000]/80 bg-[#FF0000]/15 text-[#FF5A52] shadow-[0_0_12px_-2px_rgba(255,0,0,0.6)]',
                        !isDone &&
                          !isActive &&
                          'border-base-600 bg-base-900 text-slate-500'
                      )}
                    >
                      {isDone ? (
                        <Check className="h-3.5 w-3.5 stroke-[2.5]" />
                      ) : isActive ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                      ) : (
                        <span className="h-1.5 w-1.5 rounded-full bg-slate-600" />
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      <p
                        className={cn(
                          'break-words text-sm font-semibold leading-tight transition-colors duration-300',
                          isDone
                            ? 'text-emerald-200'
                            : isActive
                              ? 'text-white'
                              : 'text-slate-500'
                        )}
                      >
                        {step.title}
                      </p>
                      <p
                        className={cn(
                          'mt-0.5 break-words text-[11px] leading-snug transition-colors duration-300',
                          isDone
                            ? 'text-emerald-300/80'
                            : isActive
                              ? 'text-slate-300'
                              : 'text-slate-600'
                        )}
                      >
                        {step.subtitle}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ol>

            {/* Tarjeta compacta de la orden */}
            {order && (
              <div className="mt-4 rounded-2xl border border-base-700 bg-base-800/60 px-4 py-3 text-xs">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="break-words font-semibold text-white">
                      {packageName || order.productName}
                    </p>
                    {playerIdLabel && (
                      <p className="mt-0.5 break-all font-mono text-[11px] text-slate-400">
                        ID: <span className="text-slate-200">{playerIdLabel}</span>
                      </p>
                    )}
                  </div>
                  <p className="shrink-0 whitespace-nowrap font-mono text-sm font-bold tabular text-white">
                    {amountLabel}
                  </p>
                </div>
                {order.code && (
                  <div className="mt-2 flex items-center justify-between gap-2 border-t border-base-700/80 pt-2 text-[11px] text-slate-400">
                    <span>Orden</span>
                    <span className="break-all font-mono font-semibold text-slate-200">
                      {order.code}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Micro-texto tranquilizador en la espera prolongada */}
            <div className="mt-3.5 flex min-h-[20px] items-center justify-center gap-1.5 text-center text-[11px] text-slate-400">
              {showReassurance ? (
                <>
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[#FF5A52]" aria-hidden />
                  <span className="min-w-0 break-words">
                    No cierres esta pantalla, esto tarda unos segundos...
                  </span>
                </>
              ) : !isCompleted ? (
                <span className="min-w-0 break-words text-slate-500">
                  Verificación segura en tiempo real
                </span>
              ) : null}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}

/**
 * Controla el breve cierre de éxito (~450 ms) cuando la verificación termina
 * como `completed` o `awaiting_manual`, y limpia timers al desmontar.
 */
export function useOrderProcessingHold() {
  const [holdStatus, setHoldStatus] = useState<string | null>(null);
  const [holdMethod, setHoldMethod] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);
  const doneRef = useRef(false);

  const clearHold = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    doneRef.current = false;
    setHoldStatus(null);
    setHoldMethod(null);
  }, []);

  const finishWithHold = useCallback(
    (status: string, onDone: () => void, methodOverride?: string | null) => {
      if (isProcessingCompletedStatus(status)) {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        doneRef.current = false;
        setHoldStatus(status);
        setHoldMethod(methodOverride ?? null);
        timerRef.current = window.setTimeout(() => {
          if (doneRef.current) return;
          doneRef.current = true;
          timerRef.current = null;
          setHoldStatus(null);
          setHoldMethod(null);
          onDone();
        }, PROCESSING_COMPLETION_HOLD_MS);
        return;
      }
      clearHold();
      onDone();
    },
    [clearHold]
  );

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  return { holdStatus, holdMethod, finishWithHold, clearHold };
}
