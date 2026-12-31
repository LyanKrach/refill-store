import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  CheckCircle2,
  ChevronLeft,
  Circle,
  Clock,
  Copy,
  Eye,
  EyeOff,
  MessageCircle,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Undo2,
  User,
  XCircle,
  Loader2,
  Search,
} from 'lucide-react';
import toast from 'react-hot-toast';
import {
  useAdminOrder,
  useAdminProviders,
  useCheckOrderProviderStatus,
  type CheckProviderStatusResponse,
  useCompleteOrder,
  useCompleteCartItem,
  useRefundOrder,
  useRetryDispatch,
  useRetryDispatchCall,
  useSetOrderNote,
} from '@/hooks/useAdmin';
import { useAuth } from '@/providers/AuthProvider';
import { useCountdown, useDocumentTitle, useCopy } from '@/hooks/useMisc';
import { Card, CardHeader } from '@/components/ui/Card';
import { ManualApproveModal } from '@/components/admin/ManualApproveModal';
import { DeliveredAccountCard } from '@/components/common/DeliveredAccountCard';
import { Button } from '@/components/ui/Button';
import { Textarea } from '@/components/ui/Field';
import { Switch } from '@/components/ui/Field';
import { ConfirmDialog } from '@/components/ui/Modal';
import { FullPageLoader, ErrorState, OrderStatusBadge, Badge } from '@/components/ui/Feedback';
import { ROUTES } from '@/lib/constants';
import { buildProviderMap, getProviderLabel } from '@/lib/providers';
import {
  formatBs,
  formatDateTime,
  formatOrderPaymentMethod,
  formatOrderPrimaryUsd,
  formatUsd,
  formatRefillCoins,
  isBinancePay,
  isUsdPaymentMethod,
} from '@/lib/format';
import { describeOrder, isDirectRechargeOrder } from '@/lib/orderItem';
import { cartItemStatusMeta } from '@/lib/cartProductRules';
import { cn, errorMessage, openWhatsapp } from '@/lib/utils';
import type { DispatchCallResult, Order } from '@/types/models';

const COMPLETED_PROVIDER_STATUSES = new Set(['completed', 'ok', 'delivered', 'success']);
const PROCESSING_PROVIDER_STATUSES = new Set([
  'processing',
  'pending',
  'queued',
  'in_progress',
  'accepted',
]);

function isCallCompleted(call: DispatchCallResult): boolean {
  const providerStatus = String(call.providerStatus ?? '').trim().toLowerCase();
  return call.status === 'success' || COMPLETED_PROVIDER_STATUSES.has(providerStatus);
}

function isCallInProgress(call: DispatchCallResult): boolean {
  const providerStatus = String(call.providerStatus ?? '').trim().toLowerCase();
  return (
    call.status === 'processing' ||
    (call.httpStatus === 202 && call.status !== 'error') ||
    (call.status === 'pending' && (call.attempts > 0 || Boolean(call.providerOrderId))) ||
    (PROCESSING_PROVIDER_STATUSES.has(providerStatus) && call.status !== 'error')
  );
}

function callHasDoNotRetryWarning(call: DispatchCallResult): boolean {
  const errorCode = (call as { errorCode?: string | null }).errorCode;
  if (typeof errorCode === 'string' && errorCode.toLowerCase() === 'not_eligible') {
    return true;
  }

  const raw = call.providerResponse as Record<string, unknown> | null | undefined;
  if (!raw || typeof raw !== 'object') return false;

  const data = (raw.data && typeof raw.data === 'object' ? raw.data : null) as Record<
    string,
    unknown
  > | null;
  const rawItems = Array.isArray(raw.items) ? raw.items : null;
  const dataItems = data && Array.isArray(data.items) ? data.items : null;

  const candidates: Array<unknown> = [
    raw.failure,
    raw.error,
    rawItems?.[0] && typeof rawItems[0] === 'object'
      ? (rawItems[0] as Record<string, unknown>).failure
      : null,
    data?.failure,
    data?.error,
    dataItems?.[0] && typeof dataItems[0] === 'object'
      ? (dataItems[0] as Record<string, unknown>).failure
      : null,
  ];

  return candidates.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const obj = entry as Record<string, unknown>;
    const action = typeof obj.action === 'string' ? obj.action.toLowerCase() : '';
    const code = typeof obj.code === 'string' ? obj.code.toLowerCase() : '';
    return action === 'do_not_retry' || code === 'not_eligible';
  });
}

/** Nombre legible del proveedor (resuelto dinámicamente). */
function providerLabel(
  provider: Order['provider'] | null | undefined,
  providersMap?: ReadonlyMap<string, import('@/types/models').ProviderRecord>
): string {
  if (!provider) return 'Sin especificar';
  return getProviderLabel(provider, providersMap);
}

export function AdminOrderDetail() {
  const { orderId } = useParams<{ orderId: string }>();
  const { isAdmin } = useAuth();
  const providersQuery = useAdminProviders(isAdmin);
  const providersMap = useMemo(
    () => buildProviderMap(providersQuery.data?.providers),
    [providersQuery.data?.providers]
  );
  const { data, isLoading, error, refetch, isFetching } = useAdminOrder(orderId);
  const { copy } = useCopy();

  const retry = useRetryDispatch();
  const retryCall = useRetryDispatchCall();
  const complete = useCompleteOrder();
  const completeCartItem = useCompleteCartItem();
  const refund = useRefundOrder();
  const setNote = useSetOrderNote();
  const checkProvider = useCheckOrderProviderStatus();
  const [lastCheckResult, setLastCheckResult] = useState<CheckProviderStatusResponse | null>(null);
  const [retryingCallIndex, setRetryingCallIndex] = useState<number | null>(null);
  const [confirmRetryCall, setConfirmRetryCall] = useState<DispatchCallResult | null>(null);

  const [note, setNoteValue] = useState('');
  const [refundOpen, setRefundOpen] = useState(false);
  const [refundToWallet, setRefundToWallet] = useState(true);
  const [completeOpen, setCompleteOpen] = useState(false);
  const [manualApproveOpen, setManualApproveOpen] = useState(false);
  const [completeItemTarget, setCompleteItemTarget] = useState<{ itemId: string; label: string } | null>(null);
  const [completeItemNote, setCompleteItemNote] = useState('');
  // Las contraseñas de las cuentas se ocultan por defecto: quedan a la vista de
  // cualquiera que mire la pantalla del panel.
  const [revealSensitive, setRevealSensitive] = useState(false);
  // Igual con los códigos de gift card: valen dinero para quien los vea.
  const [showCodes, setShowCodes] = useState(false);
  const { display: reviewTimeLeft, expired: reviewExpired } = useCountdown(
    data?.order.reviewDeadline ?? 0
  );

  useDocumentTitle(data ? `Orden ${data.order.code}` : 'Orden');

  useEffect(() => {
    if (data) setNoteValue(data.order.adminNote ?? '');
  }, [data]);

  if (isLoading) return <FullPageLoader />;
  if (error || !data) {
    return <ErrorState title="Orden no encontrada" message="Revisa el enlace e intenta de nuevo." />;
  }

  const { order, events, customer, guestCustomerStats } = data;
  const playerFields = data.playerFieldLabels ?? [];
  const walletApplied = order.pricing.walletAppliedUsd ?? 0;
  const isWhatsapp = order.origen === 'WHATSAPP' || order.canal === 'WHATSAPP';
  const isRealPhone = (value?: string | null): value is string => {
    if (!value) return false;
    const trimmed = value.trim();
    return Boolean(trimmed) && !trimmed.includes('@');
  };
  const whatsappCandidates = [
    order.customerPhoneNormalized,
    order.customerPhone,
    order.contactPhone,
    order.clienteContacto,
  ];
  const whatsappContact =
    whatsappCandidates.find((value) => Boolean(value && value.trim()))?.trim() ?? null;
  const realPhone =
    whatsappCandidates.find((value) => isRealPhone(value))?.trim() ?? null;
  const isBinance = isBinancePay(order);
  const isUsdOrder = isUsdPaymentMethod(order);
  const paymentMethodLabel = formatOrderPaymentMethod(order);
  const binanceDestination = order.payment.bankSnapshot?.binancePayId?.trim() || '';
  const bankDestinationParts = [
    order.payment.bankSnapshot?.code,
    order.payment.bankSnapshot?.idNumber,
    order.payment.method === 'transfer' ? 'Transferencia' : '',
  ]
    .map((part) => (part ?? '').trim())
    .filter(Boolean);
  const usdDestinationParts = [
    order.payment.bankSnapshot?.binancePayId,
    order.payment.bankSnapshot?.code,
    order.payment.bankSnapshot?.idNumber,
  ]
    .map((part) => (part ?? '').trim())
    .filter(Boolean);
  const paymentDestinationRow = isBinance
    ? binanceDestination
      ? { label: 'Cuenta destino', value: binanceDestination }
      : null
    : isUsdOrder
      ? order.payment.method === 'wallet' || paymentMethodLabel === 'RefillCoins'
        ? null
        : usdDestinationParts.length > 0
          ? { label: 'Cuenta destino', value: usdDestinationParts.join(' · ') }
          : null
      : bankDestinationParts.length > 0
        ? { label: 'Banco destino', value: bankDestinationParts.join(' · ') }
        : null;
  const isWhatsappGuest = Boolean(
    order.isGuestWhatsapp ||
      order.customerSource === 'whatsapp_guest' ||
      !order.uid ||
      order.uid.startsWith('whatsapp:') ||
      (isWhatsapp && order.userId === null) ||
      (isWhatsapp && !customer)
  );
  const rawGuestName = (order.customerName ?? order.user?.displayName ?? '').trim();
  const safeGuestName =
    rawGuestName &&
    rawGuestName.toLowerCase() !== 'administrador' &&
    rawGuestName.toLowerCase() !== 'admin' &&
    rawGuestName.toLowerCase() !== 'soporterefillstore@gmail.com'
      ? rawGuestName
      : 'Cliente WhatsApp';
  const guestPhone = isRealPhone(guestCustomerStats?.phoneNormalized)
    ? guestCustomerStats!.phoneNormalized!.trim()
    : realPhone;
  const guestStats = guestCustomerStats ?? {
    completedOrders: order.status === 'completed' ? 1 : 0,
    totalSpentUsd:
      order.status === 'completed' ? (order.pricing?.totalUsd ?? order.montoUsd ?? 0) : 0,
    phoneNormalized: guestPhone,
  };
  // Los de la orden si ya se completó; si no, los que ya trajo cada llamada
  // (un combo de gift cards puede quedar a medias con códigos ya entregados).
  // En recargas directas (`topup`), los comprobantes del proveedor se muestran aparte.
  const isDirectOrder = isDirectRechargeOrder(order);
  const rawOrderCodes =
    order.deliveredCodes && order.deliveredCodes.length > 0
      ? order.deliveredCodes
      : order.dispatch.calls.flatMap((call) => call.deliveredCodes ?? []);
  const deliveredCodes = isDirectOrder ? [] : rawOrderCodes;
  const providerReceipts = Array.from(
    new Set([
      ...(order.providerReceipts ?? []),
      ...order.dispatch.calls.flatMap((call) =>
        call.providerReceipt
          ? call.providerReceipt
              .split(',')
              .map((part) => part.trim())
              .filter(Boolean)
          : []
      ),
      ...(isDirectOrder ? rawOrderCodes : []),
    ])
  );

  const canRetry =
    order.fulfillment === 'auto' &&
    ['in_review', 'failed', 'paid', 'dispatching'].includes(order.status);
  const canComplete = ['in_review', 'awaiting_manual', 'failed', 'dispatching'].includes(order.status);
  const canManualApprove = [
    'awaiting_payment',
    'payment_rejected',
    'expired',
    'cancelled',
    'pending_payment',
  ].includes(order.status as string);
  const alreadyRefunded = Boolean(
    order.refundedAt ||
      order.pricing.walletRefunded ||
      order.status === 'cancelled' ||
      order.status === 'refunded'
  );
  const canRefund =
    ['in_review', 'paid', 'dispatching', 'awaiting_manual', 'failed'].includes(order.status) ||
    alreadyRefunded;
  const anyDispatchActionPending = retry.isPending || retryCall.isPending || checkProvider.isPending;

  const executeRetryCall = (callIndex: number) => {
    setRetryingCallIndex(callIndex);
    retryCall.mutate(
      { orderId: order.id, callIndex },
      {
        onSuccess: (res) => {
          void refetch();
          const label = `#${callIndex + 1}`;
          if (res.call?.status === 'success') {
            toast.success(`Llamada ${label} completada correctamente.`);
          } else if (res.call?.status === 'processing') {
            toast(`Llamada ${label} en proceso en el proveedor.`, { icon: '⏳' });
          } else {
            toast.error(
              res.call?.error || res.message || `La llamada ${label} devolvió un error.`
            );
          }
        },
        onError: (mutationError) => toast.error(errorMessage(mutationError)),
        onSettled: () => {
          setRetryingCallIndex(null);
          setConfirmRetryCall(null);
        },
      }
    );
  };

  const handleCheckProviderStatus = () => {
    checkProvider.mutate(order.id, {
      onSuccess: (res) => {
        setLastCheckResult(res);
        void refetch();

        if (res.calls.length === 1) {
          const c = res.calls[0];
          if (c.status === 'completed') {
            toast.success(
              `✔ Proveedor: Completada (${c.providerOrderId ? '#' + c.providerOrderId : 'OK'}). ${res.summary}`,
              { duration: 6000 }
            );
          } else if (c.status === 'processing') {
            toast(
              `🟡 Proveedor: Procesando (${c.providerOrderId ? '#' + c.providerOrderId : 'en cola'}). ${c.message}`,
              { duration: 6000, icon: '⏳' }
            );
          } else if (c.status === 'not_found') {
            toast(
              `⚪ No registrada en el proveedor: La llamada nunca llegó a procesarse en ${providerLabel(c.provider, providersMap)}. Es 100% seguro usar el botón de Reintentar.`,
              { duration: 8000, icon: '⚪' }
            );
          } else {
            toast.error(`❌ Proveedor: ${c.message}`, { duration: 6000 });
          }
        } else {
          const hasNotFound = res.calls.some((c) => c.status === 'not_found');
          const allOk = res.calls.every((c) => c.status === 'completed');

          if (allOk || res.orderStatus === 'completed') {
            toast.success(`✔ Combo completado: Todas las llamadas fueron confirmadas.`, { duration: 6000 });
          } else if (hasNotFound) {
            toast(`⚪ ${res.summary}`, { duration: 8000, icon: '⚪' });
          } else {
            toast(res.summary, { duration: 6000, icon: '🔍' });
          }
        }
      },
      onError: (mutationError) => {
        toast.error(errorMessage(mutationError));
      },
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          to={ROUTES.adminOrders}
          className="inline-flex items-center gap-1 text-sm text-slate-400 transition hover:text-white"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          Órdenes
        </Link>

        <button
          type="button"
          onClick={() => void refetch()}
          className="flex h-9 w-9 items-center justify-center rounded-xl border border-base-600 bg-base-800 text-slate-400 transition hover:text-white"
          aria-label="Actualizar"
        >
          <RefreshCw className={cn('h-4 w-4', isFetching && 'animate-spin')} aria-hidden />
        </button>
      </div>

      <Card>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="font-mono text-lg font-bold text-white">{order.code}</h1>
              <OrderStatusBadge status={order.status} />
              {isWhatsapp && <Badge variant="success">WhatsApp</Badge>}
              <Badge variant={order.fulfillment === 'auto' ? 'brand' : 'success'}>
                {order.fulfillment === 'auto' ? 'Automática' : 'Manual'}
              </Badge>
            </div>
            <p className="mt-1 text-sm text-slate-300">{describeOrder(order)}</p>
            <p className="text-xs text-slate-500">
              {order.gameName} · creada el {formatDateTime(order.createdAt)}
            </p>
          </div>

          <div className="text-right">
            {isUsdOrder ? (
              <>
                <p className="text-xl font-bold tabular text-white">
                  {formatOrderPrimaryUsd(order)}
                </p>
                <p className="text-xs tabular text-slate-400">
                  {paymentMethodLabel}
                </p>
              </>
            ) : (
              <>
                <p className="text-xl font-bold tabular text-white">
                  {formatBs(order.pricing.totalBs)}
                </p>
                <p className="text-xs tabular text-slate-400">
                  {formatUsd(order.pricing.totalUsd)} · tasa {order.pricing.rate}
                </p>
                {walletApplied > 0 && (
                  <p className="text-xs tabular text-amber-300">
                    RefillCoins aplicadas {formatRefillCoins(walletApplied)}
                    {order.pricing.totalBs > 0
                      ? ` · Restante ${formatUsd(order.pricing.amountDueUsd ?? Math.max(0, order.pricing.totalUsd - walletApplied))}`
                      : ' · sin transferencia'}
                  </p>
                )}
              </>
            )}
            {order.pricing.profitUsd !== undefined && (
              <p className="text-xs tabular text-emerald-400">
                Utilidad {formatUsd(order.pricing.profitUsd)}
              </p>
            )}
          </div>
        </div>

        {order.status === 'in_review' && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
            <span className="flex items-center gap-1.5 font-semibold">
              <Clock className="h-4 w-4 text-amber-300" aria-hidden />
              {order.reviewDeadline
                ? reviewExpired
                  ? 'Tiempo de revisión agotado (se reembolsará en el próximo barrido automático)'
                  : `Tiempo restante para reembolso automático: ${reviewTimeLeft ?? '—'}`
                : isWhatsapp
                  ? 'Orden de WhatsApp en revisión manual por operador'
                  : 'Orden en revisión manual (1 hora para reembolso automático)'}
            </span>
            {order.providerError && (
              <span className="text-amber-300/90">Error proveedor: {order.providerError}</span>
            )}
          </div>
        )}

        <div className="mt-4 flex flex-wrap gap-2 border-t border-base-600 pt-4">
          {canRetry && (
            <Button
              size="sm"
              loading={retry.isPending}
              disabled={anyDispatchActionPending}
              leftIcon={<RotateCcw className="h-4 w-4" aria-hidden />}
              onClick={() =>
                retry.mutate(order.id, {
                  onSuccess: () => toast.success('Reintento ejecutado.'),
                  onError: (mutationError) => toast.error(errorMessage(mutationError)),
                })
              }
            >
              Reintentar despacho
            </Button>
          )}

          {canComplete && (
            <Button
              size="sm"
              variant="success"
              leftIcon={<CheckCircle2 className="h-4 w-4" aria-hidden />}
              onClick={() => setCompleteOpen(true)}
            >
              Marcar completada
            </Button>
          )}

          {canManualApprove && isAdmin && (
            <Button
              size="sm"
              variant="success"
              leftIcon={<ShieldCheck className="h-4 w-4" aria-hidden />}
              onClick={() => setManualApproveOpen(true)}
            >
              Aprobar pago manual (Contingencia)
            </Button>
          )}

          {canRefund && isAdmin && (
            <Button
              size="sm"
              variant="danger"
              disabled={alreadyRefunded || refund.isPending}
              leftIcon={<Undo2 className="h-4 w-4" aria-hidden />}
              onClick={() => setRefundOpen(true)}
            >
              {alreadyRefunded ? 'Ya reembolsada' : 'Reembolsar'}
            </Button>
          )}

          {order.whatsappUrl && (
            <Button
              size="sm"
              variant="whatsapp"
              leftIcon={<MessageCircle className="h-4 w-4" aria-hidden />}
              onClick={() => openWhatsapp(order.whatsappUrl!)}
            >
              Abrir WhatsApp
            </Button>
          )}
        </div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        {order.deliveredAccount && (
          <div className="lg:col-span-2">
            <DeliveredAccountCard
              account={order.deliveredAccount}
              title="Cuenta entregada desde Stock (Muse IA)"
              isAdmin
            />
          </div>
        )}
        {order.orderType === 'steam_gift' && (
          <Card className="border-sky-500/35 bg-sky-950/20 lg:col-span-2">
            <CardHeader title="Regalo Directo de Steam (VE)" />
            <div className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <p className="text-xs text-slate-400">Juego</p>
                <p className="font-semibold text-white">{order.steamGameName ?? order.productName}</p>
                {order.steamAppId && (
                  <a
                    href={`https://store.steampowered.com/app/${order.steamAppId}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-0.5 inline-block text-xs font-semibold text-sky-400 hover:underline"
                  >
                    Abrir en Steam Store (AppID {order.steamAppId}) →
                  </a>
                )}
              </div>
              <div>
                <p className="text-xs text-slate-400">Código de Amigo Steam</p>
                <div className="mt-0.5 flex items-center gap-2">
                  <span className="font-mono text-[1rem] font-bold text-white">
                    {order.steamFriendCode ?? order.playerId}
                  </span>
                  <button
                    type="button"
                    onClick={() => void copy(order.steamFriendCode ?? order.playerId, 'steamFriendCode')}
                    className="rounded p-1 text-slate-400 hover:bg-base-700 hover:text-white"
                    aria-label="Copiar Código de Amigo Steam"
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </div>
              </div>
              <div>
                <p className="text-xs text-slate-400">Precio Steam VE</p>
                <p className="font-semibold tabular text-white">
                  {typeof order.steamPriceUsd === 'number' ? formatUsd(order.steamPriceUsd) : '—'}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-400">Fecha de cupo (VET)</p>
                <p className="font-mono text-sm text-slate-200">{order.quotaDate ?? '—'}</p>
              </div>
            </div>
          </Card>
        )}
        <Card>
          <CardHeader title="Cliente y jugador" icon={<User className="h-4 w-4" aria-hidden />} />
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-slate-400">Correo</dt>
              <dd className="truncate text-white">
                {isWhatsappGuest ? 'Sin cuenta web (WhatsApp)' : (order.user?.email ?? '—')}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-slate-400">Nombre</dt>
              <dd className="truncate text-white">
                {isWhatsappGuest ? safeGuestName : (order.user?.displayName ?? '—')}
              </dd>
            </div>
            {(whatsappContact || isWhatsappGuest) && (
              <div className="flex items-center justify-between gap-3">
                <dt className="text-slate-400">Teléfono / WhatsApp</dt>
                <dd className="flex items-center gap-2">
                  <span className="tabular text-white">
                    {guestPhone ?? (isWhatsappGuest ? 'Sin teléfono' : '—')}
                  </span>
                  {guestPhone && (
                    <button
                      type="button"
                      onClick={() => void copy(guestPhone, 'phone')}
                      className="rounded p-1 text-slate-500 hover:text-white"
                      aria-label="Copiar teléfono"
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  )}
                </dd>
              </div>
            )}
            {order.deliveryEmail && (
              <div className="flex items-center justify-between gap-3">
                <dt className="text-slate-400">Correo destino (transferencia)</dt>
                <dd className="flex items-center gap-2">
                  <span className="font-medium text-white">{order.deliveryEmail}</span>
                  <button
                    type="button"
                    onClick={() => void copy(order.deliveryEmail!, 'deliveryEmail')}
                    className="rounded p-1 text-slate-500 hover:text-white"
                    aria-label="Copiar correo destino"
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </dd>
              </div>
            )}
            {/* Todos los datos que pidió el juego. Para un Mobile Legends son
                dos, y sin el Zone ID no se puede reenviar la recarga a mano. */}
            {(playerFields.length > 0
              ? playerFields
              : [{ key: 'playerId', label: 'ID de jugador', sensitive: false }]
            ).map((field) => {
              const value =
                order.playerFields?.[field.key] ??
                (field.key === 'playerId' ? order.playerId : '');
              if (!value) return null;
              if (order.deliveryEmail && value === order.deliveryEmail) return null;

              return (
                <div key={field.key} className="flex items-center justify-between gap-3">
                  <dt className="text-slate-400">{field.label}</dt>
                  <dd className="flex items-center gap-2">
                    <span className="tabular text-white">
                      {field.sensitive && !revealSensitive ? '••••••••' : value}
                    </span>
                    {field.sensitive && (
                      <button
                        type="button"
                        onClick={() => setRevealSensitive((current) => !current)}
                        className="rounded p-1 text-slate-500 hover:text-white"
                        aria-label={revealSensitive ? 'Ocultar' : 'Mostrar'}
                      >
                        {revealSensitive ? (
                          <EyeOff className="h-3.5 w-3.5" aria-hidden />
                        ) : (
                          <Eye className="h-3.5 w-3.5" aria-hidden />
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void copy(value, field.key)}
                      className="rounded p-1 text-slate-500 hover:text-white"
                      aria-label={`Copiar ${field.label}`}
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </dd>
                </div>
              );
            })}
            {!isWhatsappGuest && customer ? (
              <>
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-400">Órdenes completadas</dt>
                  <dd className="tabular text-white">{customer.stats.completedOrders}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-400">Total gastado</dt>
                  <dd className="tabular text-white">{formatUsd(customer.stats.totalSpentUsd)}</dd>
                </div>
                <div className="pt-2">
                  <Link
                    to={ROUTES.adminUser(customer.uid)}
                    className="text-xs font-semibold text-neon-crimson hover:underline"
                  >
                    Ver ficha del usuario →
                  </Link>
                </div>
              </>
            ) : isWhatsappGuest ? (
              <>
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-400">Órdenes completadas</dt>
                  <dd className="tabular text-white">{guestStats.completedOrders}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-400">Total gastado</dt>
                  <dd className="tabular text-white">{formatUsd(guestStats.totalSpentUsd)}</dd>
                </div>
                <div className="pt-2">
                  {guestPhone ? (
                    <Link
                      to={`${ROUTES.adminOrders}?q=${encodeURIComponent(guestPhone)}`}
                      className="text-xs font-semibold text-neon-crimson hover:underline"
                    >
                      Ver órdenes de este teléfono →
                    </Link>
                  ) : (
                    <span className="text-xs text-slate-400">Cliente sin ficha web</span>
                  )}
                </div>
              </>
            ) : null}
          </dl>
        </Card>

        <Card>
          <CardHeader title="Pago" />
          <dl className="space-y-2 text-sm">
            <div className="flex items-center justify-between gap-3">
              <dt className="text-slate-400">{isBinance ? 'ID de orden Binance' : 'Referencia'}</dt>
              <dd className="flex items-center gap-2">
                <span className="tabular text-white">{order.payment.reference ?? '—'}</span>
                {order.payment.reference && (
                  <button
                    type="button"
                    onClick={() => void copy(order.payment.reference!, 'ref')}
                    className="rounded p-1 text-slate-500 hover:text-white"
                    aria-label={isBinance ? 'Copiar ID de orden Binance' : 'Copiar referencia'}
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden />
                  </button>
                )}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-slate-400">Verificado</dt>
              <dd className="text-white">{formatDateTime(order.payment.verifiedAt)}</dd>
            </div>
            {order.payment.verifiedBy === 'admin_manual' && (
              <div className="flex justify-between gap-3">
                <dt className="text-slate-400">Origen verificación</dt>
                <dd className="text-right font-semibold text-amber-300">
                  Admin manual (contingencia)
                </dd>
              </div>
            )}
            <div className="flex justify-between gap-3">
              <dt className="text-slate-400">Intentos</dt>
              <dd className="tabular text-white">{order.payment.attempts}</dd>
            </div>
            {(() => {
              const overpaymentBs = Number(
                order.payment.overpaymentBs ??
                  order.pricing.overpaymentBs ??
                  order.sobranteBs ??
                  0
              );
              const pendingRefundBs = Number(order.payment.pendingRefundBs ?? 0);
              return (
                <>
                  {overpaymentBs > 0 && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-slate-400">Excedente / Sobrante</dt>
                      <dd className="tabular font-semibold text-amber-300">
                        {formatBs(overpaymentBs)}
                      </dd>
                    </div>
                  )}
                  {pendingRefundBs > 0 && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-slate-400">Vuelto pendiente</dt>
                      <dd className="tabular font-semibold text-amber-300">
                        {formatBs(pendingRefundBs)}
                      </dd>
                    </div>
                  )}
                </>
              );
            })()}
            <div className="flex justify-between gap-3">
              <dt className="text-slate-400">Método</dt>
              <dd className="text-right text-white">{paymentMethodLabel}</dd>
            </div>
            {paymentDestinationRow && (
              <div className="flex justify-between gap-3">
                <dt className="text-slate-400">{paymentDestinationRow.label}</dt>
                <dd className="text-right text-white">{paymentDestinationRow.value}</dd>
              </div>
            )}
            {order.meta?.ip && (
              <div className="flex justify-between gap-3">
                <dt className="text-slate-400">IP</dt>
                <dd className="tabular text-slate-300">{order.meta.ip}</dd>
              </div>
            )}
          </dl>
        </Card>
      </div>

      {order.isCartOrder && Array.isArray(order.items) && order.items.length > 0 && (
        <Card>
          <CardHeader
            title={`Ítems del carrito (${order.items.length})`}
            description="Estado individual, costos, ganancia y cierre por línea para productos manuales."
          />
          <ul className="divide-y divide-base-600/70">
            {order.items.map((item) => {
              const st = cartItemStatusMeta(item.status);
              const canCompleteItem =
                item.status === 'manual_pending' &&
                !alreadyRefunded &&
                ['awaiting_manual', 'in_review', 'failed', 'dispatching', 'paid'].includes(order.status);
              return (
                <li
                  key={item.itemId}
                  className="flex flex-wrap items-start justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-white">
                        {item.quantity > 1 ? `${item.quantity}× ` : ''}
                        {item.productName}
                      </span>
                      <Badge variant={item.fulfillmentType === 'manual' ? 'warning' : 'info'}>
                        {item.fulfillmentType === 'manual' ? 'Manual' : 'Auto'}
                      </Badge>
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold',
                          st.className
                        )}
                      >
                        {st.label}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400">
                      <span className="text-slate-200">{item.gameName}</span>
                      {' · '}
                      <span className="font-mono text-slate-500">{item.itemId}</span>
                      {item.playerId && (
                        <>
                          {' · ID: '}
                          <span className="font-mono text-slate-200">
                            {item.playerId}
                            {item.serverId ? ` (${item.serverId})` : ''}
                          </span>
                        </>
                      )}
                      {item.deliveryEmail && (
                        <>
                          {' · Correo: '}
                          <span className="font-mono text-slate-200">{item.deliveryEmail}</span>
                        </>
                      )}
                      {item.contactPhone && ` · Tel: ${item.contactPhone}`}
                    </p>
                    {item.manualData && Object.keys(item.manualData).length > 0 && (
                      <p className="text-[11px] text-amber-200/90">
                        Extra:{' '}
                        {Object.entries(item.manualData)
                          .map(([k, v]) => `${k}: ${v}`)
                          .join(' · ')}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-3">
                    <div className="text-right text-xs">
                      <p className="text-sm font-bold tabular text-white">
                        {formatUsd(item.totalUsd)}
                      </p>
                      {item.costUsd !== undefined && (
                        <p className="tabular text-slate-400">
                          Costo {formatUsd(item.costUsd)}
                          {item.profitUsd !== undefined && (
                            <span className="text-emerald-400">
                              {' '}
                              · Gan. {formatUsd(item.profitUsd)}
                            </span>
                          )}
                        </p>
                      )}
                    </div>

                    {canCompleteItem && (
                      <Button
                        type="button"
                        size="sm"
                        variant="success"
                        loading={
                          completeCartItem.isPending &&
                          completeItemTarget?.itemId === item.itemId
                        }
                        leftIcon={<CheckCircle2 className="h-3.5 w-3.5" aria-hidden />}
                        onClick={() => {
                          setCompleteItemNote('');
                          setCompleteItemTarget({
                            itemId: item.itemId,
                            label: `${item.quantity > 1 ? `${item.quantity}× ` : ''}${item.productName} (${item.gameName})`,
                          });
                        }}
                      >
                        Completar ítem
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      {order.fulfillment === 'auto' && (
        <Card>
          <CardHeader
            title="Llamadas al proveedor"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={handleCheckProviderStatus}
                loading={checkProvider.isPending}
                disabled={anyDispatchActionPending}
                leftIcon={<Search className="h-3.5 w-3.5" aria-hidden />}
                className="text-xs"
              >
                Consultar estado al proveedor
              </Button>
            }
            description={
              order.dispatch.calls.length > 1
                ? 'Combo: las llamadas se ejecutan en secuencia. El reintento sólo repite las que fallaron.'
                : undefined
            }
          />

          {lastCheckResult && (
            <div className="mb-4 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3.5 text-xs text-sky-200">
              <div className="flex items-center justify-between font-semibold">
                <span className="flex items-center gap-1.5 text-white">
                  <Search className="h-3.5 w-3.5 text-sky-400" aria-hidden />
                  Resultado de la consulta en vivo con el proveedor:
                </span>
                <button
                  type="button"
                  onClick={() => setLastCheckResult(null)}
                  className="rounded p-1 text-slate-400 hover:text-white"
                  aria-label="Cerrar resultado"
                >
                  ✕
                </button>
              </div>
              <p className="mt-1.5 font-medium text-sky-100">{lastCheckResult.summary}</p>
              <div className="mt-2.5 space-y-1.5 divide-y divide-sky-500/15">
                {lastCheckResult.calls.map((c) => (
                  <div key={c.index} className="flex flex-wrap items-center justify-between gap-2 pt-1.5 text-slate-300">
                    <span className="font-mono text-slate-400">
                      Llamada #{c.index + 1} (paquete {c.packageId}):
                    </span>
                    <span
                      className={cn(
                        'font-medium',
                        c.status === 'completed' && 'text-emerald-400',
                        c.status === 'processing' && 'text-amber-300',
                        c.status === 'not_found' && 'text-slate-300',
                        c.status === 'failed' && 'text-red-400'
                      )}
                    >
                      {c.message}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {order.dispatch.calls.length === 0 ? (
            <p className="text-sm text-slate-400">Sin llamadas configuradas.</p>
          ) : (
            <ul className="space-y-2">
              {order.dispatch.calls.map((call) => (
                <li
                  key={call.index}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-base-900/60 px-3 py-2.5"
                >
                  <div className="flex items-center gap-2">
                    {call.status === 'success' ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-hidden />
                    ) : call.status === 'error' ? (
                      <XCircle className="h-4 w-4 text-red-400" aria-hidden />
                    ) : call.status === 'processing' ? (
                      <Loader2 className="h-4 w-4 animate-spin text-amber-400" aria-hidden />
                    ) : (
                      <Circle className="h-4 w-4 text-slate-500" aria-hidden />
                    )}
                    <span className="text-sm text-white">
                      #{call.index + 1} · package_id {call.packageId}
                      {call.providerGameId ? ` · game_id ${call.providerGameId}` : ''}
                      {/* Una orden puede mezclar proveedores. */}
                      <span className="text-slate-500"> · {providerLabel(call.provider ?? order.provider, providersMap)}</span>
                      {(call.playerId && call.playerId !== order.playerId) || (order.isCartOrder && (call.gameId || call.playerId)) ? (
                        <span className="ml-2 inline-flex items-center rounded-md bg-brand-500/15 px-2 py-0.5 font-mono text-xs text-brand-300">
                          {call.gameId ? `${call.gameId} · ` : ''}
                          {call.playerId ? `ID: ${call.playerId}` : ''}
                          {call.serverId ? ` (${call.serverId})` : ''}
                        </span>
                      ) : null}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-3">
                    <div className="text-right text-xs">
                      {call.providerOrderId && (
                        <p className="tabular text-slate-300">
                          Orden proveedor: {call.providerOrderId}
                          {call.providerStatus && (
                            <span className="text-slate-500"> · {call.providerStatus}</span>
                          )}
                        </p>
                      )}
                      {call.providerReceipt && (
                        <p className="font-mono text-slate-300">
                          Comprobante: {call.providerReceipt}
                        </p>
                      )}
                      {(call.playerName || call.playerNickname) && (
                        <p className="text-slate-300">Jugador: {call.playerName || call.playerNickname}</p>
                      )}
                      {call.error && <p className="text-red-400">{call.error}</p>}
                      <p className="text-slate-500">
                        {call.attempts} intento(s)
                        {call.httpStatus ? ` · HTTP ${call.httpStatus}` : ''}
                        {call.completedAt ? ` · ${formatDateTime(call.completedAt)}` : ''}
                      </p>
                    </div>

                    {canRetry && !alreadyRefunded && !isCallCompleted(call) && (
                      isCallInProgress(call) ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled
                          title="En proceso en el proveedor. Usa 'Consultar estado al proveedor' primero."
                          className="h-8 px-2.5 text-xs"
                        >
                          En proceso
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          loading={retryCall.isPending && retryingCallIndex === call.index}
                          disabled={anyDispatchActionPending}
                          leftIcon={<RotateCcw className="h-3.5 w-3.5" aria-hidden />}
                          onClick={() => {
                            if (callHasDoNotRetryWarning(call)) {
                              setConfirmRetryCall(call);
                            } else {
                              executeRetryCall(call.index);
                            }
                          }}
                          className="h-8 px-2.5 text-xs"
                        >
                          {retryingCallIndex === call.index && retryCall.isPending
                            ? 'Enviando...'
                            : call.attempts === 0
                              ? 'Enviar esta llamada'
                              : 'Reintentar llamada'}
                        </Button>
                      )
                    )}
                  </div>

                  {/* Respuesta cruda del proveedor: sin esto, un fallo de
                      despacho no se puede diagnosticar. */}
                  {call.providerResponse && (
                    <details className="w-full">
                      <summary className="cursor-pointer text-[11px] font-semibold text-neon-crimson">
                        Ver respuesta del proveedor
                      </summary>
                      <pre className="mt-2 max-h-56 overflow-auto rounded-lg bg-base-900 p-3 text-[11px] leading-relaxed text-slate-300">
                        {JSON.stringify(call.providerResponse, null, 2)}
                      </pre>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          )}

          {(order.providerError || order.dispatch.lastError) && (
            <p className="mt-3 rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-300">
              Último error: {order.providerError ?? order.dispatch.lastError}
            </p>
          )}

          {providerReceipts.length > 0 && (
            <div className="mt-4 rounded-xl border border-base-600 bg-base-900/40 p-3">
              <p className="mb-2 text-sm font-semibold text-slate-200">
                Comprobante del proveedor ({providerReceipts.length})
              </p>
              <p className="mb-2 text-xs text-slate-400">
                Referencia interna de la recarga directa (no es un PIN canjeable para el cliente).
              </p>
              <ul className="space-y-1.5">
                {providerReceipts.map((receipt, index) => (
                  <li
                    key={`${index}-${receipt}`}
                    className="flex items-center justify-between gap-2 rounded-lg bg-base-900/60 px-3 py-2"
                  >
                    <span className="min-w-0 break-all font-mono text-xs text-slate-200">{receipt}</span>
                    <button
                      type="button"
                      onClick={() => void copy(receipt, `receipt-${index}`)}
                      className="rounded p-1 text-slate-500 hover:text-white"
                      aria-label={`Copiar comprobante ${index + 1}`}
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Códigos de gift cards: Central One no los manda en la respuesta
              guardada (se borran de `providerResponse`), así que éste es el
              único sitio donde soporte puede verlos para reenviarlos. */}
          {deliveredCodes.length > 0 && (
            <div className="mt-4 rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-emerald-100">
                  Códigos entregados ({deliveredCodes.length})
                </p>
                <button
                  type="button"
                  onClick={() => setShowCodes((current) => !current)}
                  className="inline-flex items-center gap-1 rounded p-1 text-xs text-slate-400 hover:text-white"
                  aria-label={showCodes ? 'Ocultar códigos' : 'Mostrar códigos'}
                >
                  {showCodes ? <EyeOff className="h-3.5 w-3.5" aria-hidden /> : <Eye className="h-3.5 w-3.5" aria-hidden />}
                  {showCodes ? 'Ocultar' : 'Mostrar'}
                </button>
              </div>
              <ul className="space-y-1.5">
                {deliveredCodes.map((code, index) => (
                  <li
                    key={`${index}-${code}`}
                    className="flex items-center justify-between gap-2 rounded-lg bg-base-900/60 px-3 py-2"
                  >
                    <span className="min-w-0 break-all font-mono text-xs text-white">
                      {showCodes ? code : '•'.repeat(Math.min(code.length, 16))}
                    </span>
                    <button
                      type="button"
                      onClick={() => void copy(code, `code-${index}`)}
                      className="rounded p-1 text-slate-500 hover:text-white"
                      aria-label={`Copiar código ${index + 1}`}
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>
      )}

      <Card>
        <CardHeader title="Nota interna" description="Sólo la ve el equipo" />
        <Textarea
          value={note}
          onChange={(event) => setNoteValue(event.target.value.slice(0, 1000))}
          placeholder="Anota aquí lo que haga falta para el seguimiento…"
          rows={3}
        />
        <Button
          className="mt-3"
          size="sm"
          variant="secondary"
          loading={setNote.isPending}
          leftIcon={<Save className="h-4 w-4" aria-hidden />}
          onClick={() =>
            setNote.mutate(
              { orderId: order.id, note },
              {
                onSuccess: () => toast.success('Nota guardada.'),
                onError: (mutationError) => toast.error(errorMessage(mutationError)),
              }
            )
          }
        >
          Guardar nota
        </Button>
      </Card>

      <Card>
        <CardHeader title="Historial" />
        <ol className="space-y-3">
          {events.map((event) => (
            <li key={event.id} className="flex gap-3 text-sm">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-base-500" aria-hidden />
              <div className="min-w-0">
                <p className="text-slate-200">{event.message}</p>
                <p className="text-xs text-slate-500">
                  {formatDateTime(event.createdAt)} · {event.actor}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </Card>

      <ConfirmDialog
        open={completeOpen}
        onClose={() => setCompleteOpen(false)}
        onConfirm={() =>
          complete.mutate(
            { orderId: order.id, note: note || undefined },
            {
              onSuccess: () => {
                toast.success('Orden marcada como completada.');
                setCompleteOpen(false);
              },
              onError: (mutationError) => toast.error(errorMessage(mutationError)),
            }
          )
        }
        title="Marcar como completada"
        message="Confirma que el producto ya fue entregado al jugador. Se le notificará y se sumará a sus estadísticas."
        confirmLabel="Sí, completar"
        loading={complete.isPending}
      />

      <ConfirmDialog
        open={refundOpen}
        onClose={() => setRefundOpen(false)}
        onConfirm={() =>
          refund.mutate(
            { orderId: order.id, toWallet: refundToWallet, note: note || undefined },
            {
              onSuccess: () => {
                toast.success('Orden reembolsada.');
                setRefundOpen(false);
              },
              onError: (mutationError) => toast.error(errorMessage(mutationError)),
            }
          )
        }
        title="Reembolsar orden"
        message={
          <div className="space-y-4">
            <p>
              La orden pasará a estado <strong>cancelada</strong> y se descontará de los ingresos
              del día.
            </p>
            <Switch
              checked={refundToWallet}
              onChange={setRefundToWallet}
              label={`Acreditar ${formatRefillCoins(order.pricing.totalUsd)} en RefillCoins al cliente`}
              description="Desactívalo si vas a devolver el dinero por transferencia o pago móvil (1 USD = 1 RC)."
            />
          </div>
        }
        confirmLabel="Reembolsar"
        destructive
        loading={refund.isPending}
      />

      <ConfirmDialog
        open={Boolean(confirmRetryCall)}
        onClose={() => {
          if (!retryCall.isPending) setConfirmRetryCall(null);
        }}
        onConfirm={() => {
          if (confirmRetryCall) executeRetryCall(confirmRetryCall.index);
        }}
        title="Confirmar reintento de llamada"
        message="El proveedor indicó no reintentar para esta llamada. ¿Seguro que quieres reintentarla?"
        confirmLabel="Sí, reintentar"
        destructive
        loading={retryCall.isPending}
      />

      <ConfirmDialog
        open={Boolean(completeItemTarget)}
        onClose={() => {
          if (!completeCartItem.isPending) setCompleteItemTarget(null);
        }}
        onConfirm={() => {
          if (!completeItemTarget) return;
          completeCartItem.mutate(
            {
              orderId: order.id,
              itemId: completeItemTarget.itemId,
              note: completeItemNote.trim() || undefined,
            },
            {
              onSuccess: (res) => {
                toast.success(
                  res.order.status === 'completed'
                    ? 'Ítem completado y orden cerrada.'
                    : 'Ítem marcado como entregado.'
                );
                setCompleteItemTarget(null);
                setCompleteItemNote('');
              },
              onError: (mutationError) => toast.error(errorMessage(mutationError)),
            }
          );
        }}
        title="Completar ítem manual"
        message={
          <div className="space-y-3">
            <p>
              Confirma que ya entregaste{' '}
              <strong className="text-white">{completeItemTarget?.label}</strong>. Si no quedan
              más ítems pendientes, la orden completa se cerrará.
            </p>
            <Textarea
              label="Nota de entrega (opcional)"
              placeholder="Ej: Perfil enviado por WhatsApp"
              value={completeItemNote}
              onChange={(e) => setCompleteItemNote(e.target.value)}
              rows={2}
            />
          </div>
        }
        confirmLabel="Confirmar entrega"
        loading={completeCartItem.isPending}
      />

      <ManualApproveModal
        open={manualApproveOpen}
        onClose={() => setManualApproveOpen(false)}
        order={order}
        onSuccess={() => void refetch()}
      />
    </div>
  );
}
