/**
 * Barra fija de resumen y compra.
 *
 * Vive pegada al borde inferior mientras el cliente elige. Se muestra sólo
 * cuando ya hay un paquete seleccionado, así no roba espacio en la primera
 * pantalla, que es la más importante en móvil.
 */
import { useEffect, useRef } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowRight, Loader2, Minus, Plus, ShoppingCart } from 'lucide-react';
import { formatBs, formatUsd } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useVirtualKeyboardOpen } from '@/hooks/useVirtualKeyboardOpen';
import { setPurchaseBarState } from '@/features/catalog/purchaseBarState';
import { CurrencyIcon } from '@/components/common/CurrencyIcon';
import { resolveProductCurrencyVisual } from '@/lib/currencyVisual';
import type { Game, PublicProduct } from '@/types/models';

interface PurchaseBarProps {
  game?: Game | null;
  product: PublicProduct | null;
  quantity: number;
  onQuantityChange: (quantity: number) => void;
  /** Total ya calculado por el servidor (con cupón y nivel). */
  totalBs: number | null;
  totalUsd: number | null;
  discountUsd: number;
  onContinue: () => void;
  onAddToCart?: () => void;
  loading: boolean;
  /** Indica si hay un preview de precio en curso sin ocultar la barra. */
  updatingPrice?: boolean;
  disabled: boolean;
  disabledReason?: string;
  /** Nota breve de advertencia mostrada junto al resumen (ej. monedas WOW). */
  warningNote?: string | null;
  /**
   * Tope de unidades por orden. Las recargas de Central One van de a una
   * (el servidor rechaza más), así que el selector no debe ofrecerlas.
   */
  maxQuantity?: number;
}

const MAX_QUANTITY = 10;

export function PurchaseBar({
  game,
  product,
  quantity,
  onQuantityChange,
  totalBs,
  totalUsd,
  discountUsd,
  onContinue,
  onAddToCart,
  loading,
  updatingPrice = false,
  disabled,
  disabledReason,
  warningNote,
  maxQuantity = MAX_QUANTITY,
}: PurchaseBarProps) {
  const limit = Math.max(1, Math.min(MAX_QUANTITY, maxQuantity));
  const fallbackBs = product ? product.priceBs * quantity : 0;
  const fallbackUsd = product ? product.priceUsd * quantity : 0;
  const currencyVisual = product && game ? resolveProductCurrencyVisual(game, product) : null;
  const barRef = useRef<HTMLDivElement | null>(null);
  const isKeyboardOpen = useVirtualKeyboardOpen();
  const hasProduct = Boolean(product);

  useEffect(() => {
    if (!hasProduct || isKeyboardOpen) {
      setPurchaseBarState(false);
      return;
    }

    const measure = () => {
      const el = barRef.current;
      const height = el && el.offsetHeight > 0 ? el.offsetHeight : undefined;
      setPurchaseBarState(true, height);
    };

    measure();
    const raf = window.requestAnimationFrame(measure);
    const el = barRef.current;
    const observer =
      el && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (el && observer) {
      observer.observe(el);
    }
    window.addEventListener('resize', measure);

    return () => {
      window.cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      setPurchaseBarState(false);
    };
  }, [hasProduct, isKeyboardOpen]);

  return (
    <AnimatePresence>
      {product && (
        <motion.div
          ref={barRef}
          initial={{ y: 100, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 100, opacity: 0 }}
          transition={{ type: 'spring', damping: 28, stiffness: 320 }}
          data-tour="purchase-bar"
          className={cn(
            'fixed inset-x-0 bottom-0 z-40 border-t border-base-600 bg-base-900/95 backdrop-blur-lg',
            isKeyboardOpen && 'max-md:hidden'
          )}
        >
          {/* pb extra en móvil para no quedar debajo de la navegación inferior */}
          <div className="safe-bottom mx-auto max-w-3xl px-4 pb-[76px] pt-3 md:pb-3">
            {/* En móvil el importe va en su propia fila: un total de cinco
                cifras en bolívares no cabe junto al selector y el botón. */}
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-end sm:justify-between sm:gap-3">
              <div className="min-w-0">
                <p className="flex min-w-0 items-center gap-1.5 truncate text-xs text-slate-400">
                  {currencyVisual && (
                    <CurrencyIcon
                      game={game}
                      visual={currencyVisual}
                      className={
                        currencyVisual.badgeText
                          ? 'h-4 rounded px-1 text-[8px]'
                          : 'h-4 w-4 text-sm'
                      }
                    />
                  )}
                  <span className="truncate">
                    {quantity > 1 ? `${quantity}× ${product.name}` : product.name}
                  </span>
                </p>
                {warningNote && (
                  <p className="mt-0.5 truncate text-[11px] font-medium text-amber-300">
                    {warningNote}
                  </p>
                )}
                <div className="flex items-baseline gap-2">
                  <p className="whitespace-nowrap text-xl font-extrabold leading-tight tabular text-white">
                    {formatBs(totalBs ?? fallbackBs)}
                  </p>
                  <p className="flex items-center gap-1.5 whitespace-nowrap text-[11px] tabular text-slate-500">
                    {formatUsd(totalUsd ?? fallbackUsd)}
                    {discountUsd > 0 && (
                      <span className="font-semibold text-emerald-400">
                        −{formatUsd(discountUsd)}
                      </span>
                    )}
                    {updatingPrice && (
                      <Loader2
                        className="h-3 w-3 shrink-0 animate-spin text-slate-400"
                        aria-label="Actualizando precio"
                      />
                    )}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2 sm:flex-nowrap">
                <div className="flex items-center gap-1 rounded-xl border border-base-600 bg-base-800 p-1">
                  <button
                    type="button"
                    onClick={() => onQuantityChange(Math.max(1, quantity - 1))}
                    disabled={quantity <= 1}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-base-700 disabled:opacity-30"
                    aria-label="Quitar una unidad"
                  >
                    <Minus className="h-3.5 w-3.5" aria-hidden />
                  </button>
                  <span className="w-6 text-center text-sm font-bold tabular text-white">
                    {quantity}
                  </span>
                  <button
                    type="button"
                    onClick={() => onQuantityChange(Math.min(limit, quantity + 1))}
                    disabled={quantity >= limit}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-base-700 disabled:opacity-30"
                    aria-label="Añadir una unidad"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </div>

                {onAddToCart && (
                  <button
                    type="button"
                    onClick={onAddToCart}
                    className={cn(
                      'inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-xl border border-base-500 bg-base-800 px-3 text-sm font-semibold text-white transition sm:flex-none sm:px-4',
                      'hover:border-neon-red/60 hover:bg-base-700 active:scale-[0.98]'
                    )}
                    aria-label="Agregar al carrito"
                  >
                    <ShoppingCart className="h-4 w-4 text-neon-crimson" aria-hidden />
                    <span className="sm:hidden">Agregar</span>
                    <span className="hidden sm:inline">Agregar al carrito</span>
                  </button>
                )}

                <button
                  type="button"
                  data-tour-action="continue"
                  onClick={onContinue}
                  disabled={disabled || loading}
                  title={disabled ? disabledReason : undefined}
                  className={cn(
                    'inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-xl px-4 text-sm font-bold text-white transition sm:flex-none sm:px-5',
                    'bg-brand-gradient shadow-glow active:scale-[0.98]',
                    'disabled:opacity-40 disabled:shadow-none'
                  )}
                >
                  {loading ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  ) : (
                    <>
                      Continuar
                      <ArrowRight className="h-4 w-4" aria-hidden />
                    </>
                  )}
                </button>
              </div>
            </div>

            {disabled && disabledReason && (
              <p className="mt-2 text-center text-[11px] text-amber-400">{disabledReason}</p>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
