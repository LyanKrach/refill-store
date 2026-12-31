/** Panel deslizable del Carrito Global (desktop y móvil). */
import { useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowRight, Minus, Plus, ShoppingCart, Trash2, X, Info } from 'lucide-react';
import { useCart, type CartItem } from '@/providers/CartProvider';
import { groupCartItemsByAccount } from '@/lib/cartLogic';
import { useConfig } from '@/providers/ConfigProvider';
import { useBodyScrollLock } from '@/hooks/useBodyScrollLock';
import { Button } from '@/components/ui/Button';
import { ROUTES } from '@/lib/constants';
import { formatBs, formatUsd } from '@/lib/format';

export function CartDrawer() {
  const {
    items,
    totalUnits,
    subtotalUsd,
    isMixed,
    isDrawerOpen,
    closeDrawer,
    updateQuantity,
    removeItem,
    clearCart,
  } = useCart();
  const { toBs } = useConfig();
  const navigate = useNavigate();

  useBodyScrollLock(isDrawerOpen);

  useEffect(() => {
    if (!isDrawerOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeDrawer();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isDrawerOpen, closeDrawer]);

  const grouped = useMemo(() => groupCartItemsByAccount<CartItem>(items), [items]);

  const handleGoToCheckout = () => {
    closeDrawer();
    navigate(ROUTES.cart);
  };

  return (
    <AnimatePresence>
      {isDrawerOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end"
          role="dialog"
          aria-modal="true"
          aria-label="Carrito de compras"
        >
          <motion.button
            type="button"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={closeDrawer}
            aria-label="Cerrar carrito"
            className="absolute inset-0 bg-black/70 backdrop-blur-sm"
          />

          <motion.aside
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'spring', damping: 30, stiffness: 320 }}
            className="relative flex h-full w-full max-w-md flex-col border-l border-base-600 bg-base-900 shadow-2xl"
          >
            {/* Cabecera */}
            <div className="safe-top flex items-center justify-between border-b border-base-600 px-4 py-3.5">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-neon-red/15 text-neon-red">
                  <ShoppingCart className="h-4.5 w-4.5" aria-hidden />
                </span>
                <div>
                  <h2 className="text-[1rem] font-bold text-white">Tu carrito</h2>
                  <p className="text-xs text-slate-400">
                    {totalUnits} {totalUnits === 1 ? 'unidad' : 'unidades'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeDrawer}
                className="flex h-9 w-9 items-center justify-center rounded-xl text-slate-400 transition hover:bg-base-700 hover:text-white"
                aria-label="Cerrar carrito"
              >
                <X className="h-5 w-5" aria-hidden />
              </button>
            </div>

            {/* Cuerpo */}
            <div className="flex-1 overflow-y-auto overscroll-y-contain p-4">
              {items.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center py-12 text-center">
                  <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-base-800 text-slate-500">
                    <ShoppingCart className="h-7 w-7" aria-hidden />
                  </div>
                  <p className="text-sm font-semibold text-white">Tu carrito está vacío</p>
                  <p className="mt-1 max-w-xs text-xs text-slate-400">
                    Agrega productos de uno o varios juegos para pagarlos en un solo Pago Móvil.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {isMixed && (
                    <div className="flex gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-xs text-amber-200">
                      <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden />
                      <p>
                        Tu carrito mezcla productos automáticos y manuales. Los automáticos se
                        entregan al instante y los manuales los completa nuestro equipo.
                      </p>
                    </div>
                  )}

                  {grouped.map((group) => (
                    <section
                      key={group.accountKey}
                      className="overflow-hidden rounded-2xl border border-base-600 bg-base-800/70"
                    >
                      <div className="flex items-center justify-between gap-2 border-b border-base-600/80 px-3.5 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          {group.gameImage && (
                            <img
                              src={group.gameImage}
                              alt=""
                              className="h-6 w-6 shrink-0 rounded-md object-cover"
                            />
                          )}
                          <div className="min-w-0">
                            <h3 className="truncate text-xs font-bold uppercase tracking-wide text-slate-200">
                              {group.gameName}
                            </h3>
                            {(group.account.playerId || group.account.deliveryEmail) && (
                              <p className="truncate text-[11px] text-slate-400">
                                {group.account.playerId ? (
                                  <>
                                    {group.account.playerNickname
                                      ? `${group.account.playerNickname} · `
                                      : ''}
                                    ID {group.account.playerId}
                                    {group.account.serverId ? ` (${group.account.serverId})` : ''}
                                  </>
                                ) : (
                                  group.account.deliveryEmail
                                )}
                              </p>
                            )}
                          </div>
                        </div>
                      </div>

                      <ul className="divide-y divide-base-600/60">
                        {group.items.map((item) => {
                          const isUnique = item.maxQuantity === 1;
                          return (
                            <li key={item.lineId} className="p-3.5">
                              <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <p className="text-sm font-semibold text-white">
                                      {item.productName}
                                    </p>
                                    {item.fulfillmentType === 'manual' && (
                                      <span className="rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                                        Manual
                                      </span>
                                    )}
                                    {isUnique && (
                                      <span className="rounded-full border border-base-500 bg-base-700 px-2 py-0.5 text-[10px] font-semibold text-slate-300">
                                        Máx. 1
                                      </span>
                                    )}
                                  </div>
                                  <p className="mt-0.5 text-xs tabular text-slate-400">
                                    {formatUsd(item.unitPriceUsd)} c/u
                                  </p>
                                </div>
                                <div className="shrink-0 text-right">
                                  <p className="text-sm font-bold tabular text-white">
                                    {formatUsd(item.unitPriceUsd * item.quantity)}
                                  </p>
                                  <p className="text-[11px] tabular text-slate-500">
                                    {formatBs(toBs(item.unitPriceUsd * item.quantity))}
                                  </p>
                                </div>
                              </div>

                              <div className="mt-2.5 flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1 rounded-xl border border-base-600 bg-base-900 p-0.5">
                                  <button
                                    type="button"
                                    onClick={() => updateQuantity(item.lineId, item.quantity - 1)}
                                    disabled={item.quantity <= 1}
                                    className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-300 transition hover:bg-base-700 disabled:opacity-30"
                                    aria-label={`Quitar una unidad de ${item.productName}`}
                                  >
                                    <Minus className="h-3.5 w-3.5" aria-hidden />
                                  </button>
                                  <span className="w-6 text-center text-xs font-bold tabular text-white">
                                    {item.quantity}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => updateQuantity(item.lineId, item.quantity + 1)}
                                    disabled={item.quantity >= item.maxQuantity}
                                    title={isUnique ? 'Máx. 1 unidad por orden' : undefined}
                                    className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-300 transition hover:bg-base-700 disabled:opacity-30"
                                    aria-label={`Añadir una unidad de ${item.productName}`}
                                  >
                                    <Plus className="h-3.5 w-3.5" aria-hidden />
                                  </button>
                                </div>

                                <button
                                  type="button"
                                  onClick={() => removeItem(item.lineId)}
                                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-400 transition hover:bg-red-500/10 hover:text-red-300"
                                  aria-label={`Eliminar ${item.productName}`}
                                >
                                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                                  Eliminar
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  ))}
                </div>
              )}
            </div>

            {/* Pie */}
            {items.length > 0 && (
              <div className="safe-bottom border-t border-base-600 bg-base-900 p-4">
                <div className="mb-3 flex items-baseline justify-between gap-3">
                  <span className="text-sm text-slate-400">Subtotal estimado</span>
                  <div className="text-right">
                    <p className="text-lg font-extrabold tabular text-white">
                      {formatBs(toBs(subtotalUsd))}
                    </p>
                    <p className="text-xs tabular text-slate-400">{formatUsd(subtotalUsd)}</p>
                  </div>
                </div>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={clearCart}
                    className="shrink-0"
                    leftIcon={<Trash2 className="h-4 w-4" aria-hidden />}
                  >
                    Vaciar
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    fullWidth
                    onClick={handleGoToCheckout}
                    rightIcon={<ArrowRight className="h-4 w-4" aria-hidden />}
                  >
                    Ir al checkout del carrito
                  </Button>
                </div>
              </div>
            )}
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
}
