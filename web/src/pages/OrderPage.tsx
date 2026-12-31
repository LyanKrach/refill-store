import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  CheckCircle2,
  ChevronLeft,
  Circle,
  Clock,

  MessageCircle,
  Send,
  Coins,
  XCircle,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { useOrder, useLiveOrder, useCancelOrder } from '@/hooks/useOrders';
import { useDocumentTitle, useCountdown } from '@/hooks/useMisc';
import { useConfig } from '@/providers/ConfigProvider';
import { Button, ButtonLink } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/Modal';
import { OrderStatusBadge, FullPageLoader, ErrorState } from '@/components/ui/Feedback';
import { CopyField } from '@/components/common/CopyField';
import { DeliveredAccountCard } from '@/components/common/DeliveredAccountCard';
import { ROUTES } from '@/lib/constants';
import {
  formatBs,
  formatDateTime,
  formatOrderPaymentMethod,
  formatOrderPrimaryUsd,
  formatUsd,
  formatRefillCoins,
  isUsdPaymentMethod,
  statusMeta,
  toMillis,
} from '@/lib/format';
import { describeOrder, orderShowsDigitalCodes } from '@/lib/orderItem';
import { cartItemStatusMeta } from '@/lib/cartProductRules';
import { cn, errorMessage, openWhatsapp } from '@/lib/utils';
import { buildTelegramOrderUrl, getActiveSupportChannels, resolveManualWhatsappUrl } from '@/lib/support';
import type { OrderEvent } from '@/types/models';

function Timeline({ events }: { events: OrderEvent[] }) {
  if (events.length === 0) return null;

  const iconFor = (event: OrderEvent) => {
    if (event.type.includes('error') || event.type.includes('rejected') || event.type.includes('failed')) {
      return <XCircle className="h-4 w-4 text-red-400" aria-hidden />;
    }
    if (
      event.type.includes('ok') ||
      event.type === 'completed' ||
      event.type === 'payment_verified' ||
      event.type === 'manual_ready'
    ) {
      return <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-hidden />;
    }
    return <Circle className="h-4 w-4 text-slate-500" aria-hidden />;
  };

  return (
    <ol className="space-y-4">
      {events.map((event, index) => (
        <li key={event.id} className="relative flex gap-3 pl-1">
          {index < events.length - 1 && (
            <span className="absolute left-[11px] top-6 h-full w-px bg-base-600" aria-hidden />
          )}
          <span className="relative z-10 mt-0.5 shrink-0">{iconFor(event)}</span>
          <div className="min-w-0 pb-1">
            <p className="text-sm text-slate-200">{event.message}</p>
            <p className="mt-0.5 text-xs text-slate-500">{formatDateTime(event.createdAt)}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

const AUTO_DELIVERY_STATUSES = new Set(['paid', 'dispatching']);
const WHATSAPP_COOLDOWN_MS = 10 * 60 * 1000;

export function OrderPage() {
  const { orderId } = useParams<{ orderId: string }>();
  const navigate = useNavigate();
  const { data, isLoading, error } = useOrder(orderId);
  const { config } = useConfig();
  const cancelOrder = useCancelOrder();
  const [confirmCancel, setConfirmCancel] = useState(false);

  const order = useLiveOrder(orderId, data?.order);

  // La cuenta atrás del pago corre aquí igual que en el checkout: si el cliente
  // vuelve a la orden, ve el tiempo que le queda de verdad.
  const { display: timeLeft, expired } = useCountdown(order?.expiresAt ?? 0);

  const isActiveAutoDelivery = Boolean(
    order &&
      order.fulfillment === 'auto' &&
      AUTO_DELIVERY_STATUSES.has(order.status) &&
      !order.dispatch?.lastError &&
      !order.providerError &&
      !(order.dispatch?.calls ?? []).some((call) => call.status === 'error')
  );

  const autoDeliveryStartedAtMs = order
    ? (toMillis(order.payment?.verifiedAt) ??
      toMillis(order.dispatch?.startedAt) ??
      toMillis(order.updatedAt) ??
      toMillis(order.createdAt))
    : null;

  const whatsappCooldownEndsAt =
    isActiveAutoDelivery && autoDeliveryStartedAtMs !== null
      ? autoDeliveryStartedAtMs + WHATSAPP_COOLDOWN_MS
      : null;

  const { display: whatsappCooldownLeft, expired: whatsappCooldownExpired } =
    useCountdown(whatsappCooldownEndsAt);

  const isWhatsappCoolingDown =
    isActiveAutoDelivery && !whatsappCooldownExpired && whatsappCooldownLeft !== null;

  useDocumentTitle(order ? `Orden ${order.code}` : 'Orden');

  if (isLoading) return <FullPageLoader label="Cargando tu orden…" />;

  if (error || !order) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16">
        <ErrorState
          title="Orden no encontrada"
          message="No pudimos encontrar esta orden en tu cuenta."
          action={
            <ButtonLink to={ROUTES.orders} variant="secondary">
              Ver mis órdenes
            </ButtonLink>
          }
        />
      </div>
    );
  }

  const meta = statusMeta(order.status);
  const { showWhatsapp, showTelegram } = getActiveSupportChannels(config);
  const canPay = ['awaiting_payment', 'payment_rejected'].includes(order.status);

  const labels = data?.playerFieldLabels ?? [];
  const walletApplied = order.pricing.walletAppliedUsd ?? 0;
  const isUsdOrder = isUsdPaymentMethod(order);
  const isWalletOnly =
    order.payment.method === 'wallet' ||
    (walletApplied > 0 && !order.payment.reference && (order.pricing.totalBs ?? 0) <= 0);

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      <Link
        to={ROUTES.orders}
        className="mb-4 inline-flex items-center gap-1 text-sm text-slate-400 transition hover:text-white"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden />
        Mis órdenes
      </Link>

      <div className="card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-400">
              <span>
                Orden <span className="tabular text-slate-300">{order.code}</span>
              </span>
              {(order.canal === 'WHATSAPP' ||
                order.origen === 'WHATSAPP' ||
                order.code.startsWith('WA-')) && (
                <span className="inline-flex items-center rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold normal-case tracking-normal text-emerald-300">
                  WhatsApp
                </span>
              )}
            </p>
            <h1 className="mt-1 text-xl font-bold text-white">{describeOrder(order)}</h1>
            <p className="mt-0.5 text-sm text-slate-400">{order.gameName}</p>
            {order.orderType === 'steam_gift' && order.steamAppId && (
              <a
                href={`https://store.steampowered.com/app/${order.steamAppId}`}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-sky-400 hover:underline"
              >
                Ver juego en Steam Store →
              </a>
            )}
          </div>
          <OrderStatusBadge status={order.status} />
        </div>

        <p
          className={cn(
            'mt-4 rounded-xl px-4 py-3 text-sm',
            order.status === 'completed'
              ? 'bg-emerald-500/10 text-emerald-200'
              : order.status === 'in_review' ||
                  order.status === 'failed' ||
                  order.status === 'payment_rejected'
                ? 'bg-amber-500/10 text-amber-200'
                : 'bg-base-900 text-slate-300'
          )}
        >
          {meta.description}
        </p>

        {order.status === 'completed' && order.deliveredAccount && (
          <div className="mt-4">
            <DeliveredAccountCard account={order.deliveredAccount} />
          </div>
        )}

        {order.status === 'completed' && orderShowsDigitalCodes(order) && (
          <div className="mt-4 rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-4 text-left">
            <h2 className="mb-3 text-sm font-bold text-emerald-100">Tus códigos digitales</h2>
            <div className="space-y-2">
              {(order.deliveredCodes ?? []).map((code, index) => (
                <CopyField key={`${index}-${code}`} label={`Código ${index + 1}`} value={code} emphasis />
              ))}
            </div>
          </div>
        )}

        {order.status === 'awaiting_manual' && (() => {
          const manualWhatsappUrl = resolveManualWhatsappUrl(order, config);
          return (
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              {showWhatsapp && manualWhatsappUrl && (
                <Button
                  variant="whatsapp"
                  size="lg"
                  fullWidth
                  leftIcon={<MessageCircle className="h-5 w-5" aria-hidden />}
                  onClick={() => openWhatsapp(manualWhatsappUrl)}
                >
                  Continuar por WhatsApp
                </Button>
              )}
              {showTelegram && (
                <ButtonLink
                  to={buildTelegramOrderUrl(order.code, true, config)}
                  external
                  variant="telegram"
                  size="lg"
                  fullWidth
                  leftIcon={<Send className="h-5 w-5" aria-hidden />}
                >
                  Continuar por Telegram
                </ButtonLink>
              )}
            </div>
          );
        })()}

        {canPay && (
          <>
            {!expired && timeLeft && (
              <p className="mt-4 flex items-center justify-center gap-1.5 rounded-full bg-amber-500/15 px-3 py-1.5 text-sm font-semibold text-amber-300">
                <Clock className="h-3.5 w-3.5" aria-hidden />
                Tiempo para pagar: <span className="tabular">{timeLeft}</span>
              </p>
            )}

            <ButtonLink
              className="mt-4"
              // Retoma ESTA orden: mantiene el monto, la tasa, los datos del
              // jugador y el reloj. Antes abría un checkout nuevo desde cero.
              to={
                order.gameId === 'wallet'
                  ? `/cuenta/saldo?orden=${order.id}`
                  : order.orderType === 'steam_gift'
                    ? `${ROUTES.steam}?orden=${order.id}`
                    : order.isCartOrder
                      ? `${ROUTES.cart}?orden=${order.id}`
                      : `${ROUTES.checkout(order.productId)}?orden=${order.id}`
              }
              fullWidth
              size="lg"
            >
              {expired ? 'Ver el estado del pago' : 'Completar el pago'}
            </ButtonLink>

            <Button
              className="mt-2"
              variant="ghost"
              fullWidth
              onClick={() => setConfirmCancel(true)}
            >
              Cancelar esta orden
            </Button>
          </>
        )}
      </div>

      {order.isCartOrder && Array.isArray(order.items) && order.items.length > 0 && (
        <div className="card mt-4">
          <h2 className="mb-3 text-sm font-semibold text-white">
            Productos en esta orden ({order.items.length})
          </h2>
          <ul className="divide-y divide-base-600/70">
            {order.items.map((item) => {
              const st = cartItemStatusMeta(item.status);
              return (
                <li
                  key={item.itemId}
                  className="flex flex-wrap items-start justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold text-white">
                        {item.quantity > 1 ? `${item.quantity}× ` : ''}
                        {item.productName}
                      </p>
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold',
                          st.className
                        )}
                      >
                        {st.label}
                      </span>
                    </div>
                    <p className="mt-0.5 break-words text-xs text-slate-400">
                      {item.gameName}
                      {item.fulfillmentType === 'manual' ? ' · Entrega manual' : ' · Automático'}
                      {item.playerId
                        ? ` · ID ${item.playerId}${item.serverId ? ` (${item.serverId})` : ''}${
                            item.playerNickname ? ` · ${item.playerNickname}` : ''
                          }`
                        : item.deliveryEmail
                          ? ` · ${item.deliveryEmail}`
                          : ''}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="text-sm font-bold tabular text-white">
                      {formatUsd(item.totalUsd)}
                    </p>
                    {item.discountUsd > 0 ? (
                      <p className="text-[11px] tabular text-emerald-400">
                        Desc. −{formatUsd(item.discountUsd)}
                      </p>
                    ) : (
                      <p className="text-[11px] tabular text-slate-500">
                        {formatUsd(item.subtotalUsd)}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <div className="card">
          <h2 className="mb-3 text-sm font-semibold text-white">Detalle de la compra</h2>
          <dl className="space-y-2 text-sm">
            {/* Se listan las cuentas destino: en carritos multicuenta se muestra
                cada cuenta única con su ID, servidor y apodo verificado. */}
            {order.isCartOrder &&
            Array.isArray(order.items) &&
            new Set(
              order.items
                .filter((i) => Boolean(i.playerId || i.deliveryEmail))
                .map(
                  (i) =>
                    `${i.gameId}::${(i.playerId || '').trim()}::${(i.serverId || '').trim()}::${(i.deliveryEmail || '').trim().toLowerCase()}`
                )
            ).size > 1 ? (
              <div className="space-y-1.5">
                <dt className="text-slate-400">Cuentas destino</dt>
                <dd className="space-y-1">
                  {Array.from(
                    new Map(
                      order.items
                        .filter((i) => Boolean(i.playerId || i.deliveryEmail))
                        .map((i) => {
                          const key = `${i.gameId}::${(i.playerId || '').trim()}::${(i.serverId || '').trim()}::${(i.deliveryEmail || '').trim().toLowerCase()}`;
                          return [key, i];
                        })
                    ).values()
                  ).map((acc) => (
                    <p
                      key={`${acc.gameId}-${acc.playerId}-${acc.serverId ?? ''}-${acc.deliveryEmail ?? ''}`}
                      className="break-words text-xs tabular text-white"
                    >
                      {acc.gameName}:{' '}
                      {acc.playerId
                        ? `ID ${acc.playerId}${acc.serverId ? ` (${acc.serverId})` : ''}${
                            acc.playerNickname ? ` · ${acc.playerNickname}` : ''
                          }`
                        : acc.deliveryEmail}
                    </p>
                  ))}
                </dd>
              </div>
            ) : (
              (labels.length > 0
                ? labels
                : [{ key: 'playerId', label: 'ID de jugador', sensitive: false }]
              ).map((field) => {
                const value =
                  order.playerFields?.[field.key] ??
                  (field.key === 'playerId' ? order.playerId : '');
                if (!value) return null;

                return (
                  <div key={field.key} className="flex justify-between gap-3">
                    <dt className="text-slate-400">{field.label}</dt>
                    <dd className="tabular text-white">
                      {field.sensitive ? '••••••' : value}
                    </dd>
                  </div>
                );
              })
            )}
            <div className="flex justify-between gap-3">
              <dt className="text-slate-400">Cantidad</dt>
              <dd className="text-white">{order.pricing.quantity}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-slate-400">Subtotal</dt>
              <dd className="tabular text-white">{formatUsd(order.pricing.subtotalUsd)}</dd>
            </div>
            {order.pricing.discountUsd > 0 && (
              <div className="flex justify-between gap-3">
                <dt className="text-slate-400">
                  Descuento
                  {order.pricing.couponCode && (
                    <span className="ml-1 text-xs text-neon-crimson">
                      ({order.pricing.couponCode})
                    </span>
                  )}
                </dt>
                <dd className="tabular text-emerald-400">
                  −{formatUsd(order.pricing.discountUsd)}
                </dd>
              </div>
            )}
            {walletApplied > 0 && (
              <>
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-400">Total de la orden</dt>
                  <dd className="tabular text-slate-200">{formatUsd(order.pricing.totalUsd)}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="flex items-center gap-1.5 text-slate-400">
                    <Coins className="h-3.5 w-3.5 text-amber-400" aria-hidden />
                    RefillCoins aplicadas
                  </dt>
                  <dd className="tabular text-amber-400">−{formatRefillCoins(walletApplied)}</dd>
                </div>
              </>
            )}
            <div className="flex justify-between gap-3 border-t border-base-600 pt-2">
              <dt className="font-semibold text-white">
                {isUsdOrder
                  ? 'Total'
                  : order.pricing.totalBs > 0
                    ? walletApplied > 0
                      ? 'Restante'
                      : 'Total transferido'
                    : 'Total'}
              </dt>
              <dd className="text-right">
                <span className="block font-bold tabular text-white">
                  {isUsdOrder
                    ? order.payment.method === 'wallet' || isWalletOnly
                      ? 'Pagado con RefillCoins'
                      : formatOrderPrimaryUsd(order)
                    : order.pricing.totalBs > 0
                      ? formatBs(order.pricing.totalBs)
                      : 'Pagado con RefillCoins'}
                </span>
                <span className="block text-xs tabular text-slate-500">
                  {isUsdOrder
                    ? formatOrderPaymentMethod(order)
                    : walletApplied > 0 && order.pricing.totalBs > 0
                      ? `${formatUsd(order.pricing.amountDueUsd ?? Math.max(0, order.pricing.totalUsd - walletApplied))} · tasa ${order.pricing.rate}`
                      : `${formatUsd(order.pricing.totalUsd)} · tasa ${order.pricing.rate}`}
                </span>
              </dd>
            </div>
          </dl>
        </div>

        <div className="card">
          <h2 className="mb-3 text-sm font-semibold text-white">Pago</h2>
          {isWalletOnly ? (
            <div className="space-y-1.5 rounded-xl border border-amber-500/20 bg-amber-500/5 p-3">
              <div className="flex items-center gap-2 text-sm font-medium text-amber-300">
                <Coins className="h-4 w-4" aria-hidden />
                <span>RefillCoins (Saldo en billetera)</span>
              </div>
              <p className="flex items-center gap-1.5 text-xs text-slate-400">
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden />
                Verificado automáticamente
                {order.payment.verifiedAt && (
                  <span className="text-slate-500">
                    · {formatDateTime(order.payment.verifiedAt)}
                  </span>
                )}
              </p>
            </div>
          ) : order.payment.reference ? (
            <div className="space-y-2">
              <CopyField label="Referencia" value={order.payment.reference} />
              <p className="flex items-center gap-1.5 text-xs text-slate-500">
                <Clock className="h-3 w-3" aria-hidden />
                Verificado el {formatDateTime(order.payment.verifiedAt)}
              </p>
            </div>
          ) : (
            <p className="text-sm text-slate-400">
              Aún no has enviado la referencia de este pago.
            </p>
          )}

          <dl className="mt-4 space-y-1.5 border-t border-base-600 pt-3 text-xs">
            {!isWalletOnly && order.payment.bankSnapshot?.name && (
              <div className="flex justify-between gap-3">
                <dt className="text-slate-500">Banco</dt>
                <dd className="text-slate-300">
                  {order.payment.bankSnapshot.code} · {order.payment.bankSnapshot.name}
                </dd>
              </div>
            )}
            <div className="flex justify-between gap-3">
              <dt className="text-slate-500">Método</dt>
              <dd className="text-slate-300">
                {formatOrderPaymentMethod(order)}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-slate-500">Creada</dt>
              <dd className="text-slate-300">{formatDateTime(order.createdAt)}</dd>
            </div>
          </dl>
        </div>
      </div>

      {order.fulfillment === 'auto' && order.dispatch.calls.length > 0 && (
        <div className="card mt-4">
          <h2 className="mb-3 text-sm font-semibold text-white">
            Entrega
            {order.dispatch.calls.length > 1 && (
              <span className="ml-2 text-xs font-normal text-slate-400">
                Este combo se acredita en {order.dispatch.calls.length} recargas
              </span>
            )}
          </h2>
          <ul className="space-y-2">
            {order.dispatch.calls.map((call) => (
              <li
                key={call.index}
                className="flex items-center justify-between gap-3 rounded-xl bg-base-900/60 px-3 py-2.5 text-sm"
              >
                <span className="flex items-center gap-2 text-slate-300">
                  {call.status === 'success' ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-hidden />
                  ) : call.status === 'error' ? (
                    <XCircle className="h-4 w-4 text-red-400" aria-hidden />
                  ) : (
                    <Circle className="h-4 w-4 text-slate-500" aria-hidden />
                  )}
                  Recarga {call.index + 1}
                </span>
                <span
                  className={cn(
                    'text-xs font-medium',
                    call.status === 'success'
                      ? 'text-emerald-400'
                      : call.status === 'error'
                        ? 'text-red-400'
                        : 'text-slate-500'
                  )}
                >
                  {call.status === 'success'
                    ? 'Entregada'
                    : call.status === 'error'
                      ? 'Con error'
                      : 'Pendiente'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {data?.events && data.events.length > 0 && (
        <div className="card mt-4">
          <h2 className="mb-4 text-sm font-semibold text-white">Historial</h2>
          <Timeline events={data.events} />
        </div>
      )}

      {(showWhatsapp || showTelegram) && (
        <div className="mt-4 space-y-3">
          {showWhatsapp && config?.supportUrl && isActiveAutoDelivery && (
            <div className="flex items-start gap-2.5 rounded-xl border border-indigo-500/25 bg-indigo-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-indigo-100">
              <Clock className="mt-0.5 h-4 w-4 shrink-0 text-indigo-300" aria-hidden />
              <p>
                Tu recarga está en envío automático. A veces el sistema del juego tarda unos minutos
                extra y <strong className="font-semibold text-white">escribir por WhatsApp no acelera la entrega</strong>. Esta pantalla se actualiza sola.
              </p>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {showWhatsapp && config?.supportUrl && (
              isWhatsappCoolingDown ? (
                <Button
                  type="button"
                  variant="whatsapp"
                  fullWidth
                  disabled
                  className="h-auto min-h-11 py-2.5 text-center leading-tight"
                  leftIcon={<Clock className="h-4 w-4 shrink-0" aria-hidden />}
                >
                  <span>
                    Soporte por WhatsApp disponible en{' '}
                    <span className="tabular">{whatsappCooldownLeft}</span>
                  </span>
                </Button>
              ) : (
                <ButtonLink
                  to={`${config.supportUrl}%0AOrden%3A%20${order.code}`}
                  external
                  variant="whatsapp"
                  fullWidth
                  leftIcon={<MessageCircle className="h-4 w-4" aria-hidden />}
                >
                  Ayuda por WhatsApp
                </ButtonLink>
              )
            )}
            {showTelegram && (
              <ButtonLink
                to={buildTelegramOrderUrl(order.code, false, config)}
                external
                variant="telegram"
                fullWidth
                leftIcon={<Send className="h-4 w-4" aria-hidden />}
              >
                Ayuda por Telegram
              </ButtonLink>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmCancel}
        onClose={() => setConfirmCancel(false)}
        onConfirm={() =>
          cancelOrder.mutate(order.id, {
            onSuccess: () => {
              toast.success(
                walletApplied > 0
                  ? `Orden cancelada. Te devolvimos ${formatRefillCoins(walletApplied)} a tus RefillCoins.`
                  : 'Orden cancelada.'
              );
              setConfirmCancel(false);
              navigate(ROUTES.orders);
            },
            onError: (mutationError) => toast.error(errorMessage(mutationError)),
          })
        }
        title="Cancelar la orden"
        message={
          walletApplied > 0
            ? `Se anulará la orden ${order.code} y te devolveremos ${formatRefillCoins(walletApplied)} en RefillCoins. Si ya transferiste, no la canceles: escríbenos.`
            : `Se anulará la orden ${order.code}. Si ya transferiste el dinero, no la canceles: escríbenos por soporte.`
        }
        confirmLabel="Sí, cancelar"
        cancelLabel="Volver"
        destructive
        loading={cancelOrder.isPending}
      />
    </div>
  );
}
