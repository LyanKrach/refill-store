import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  Clock,
  ExternalLink,
  Gift,
  HelpCircle,
  Loader2,
  Search,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { api, ApiError, isGatewayTimeout } from '@/lib/api';
import { useAuth } from '@/providers/AuthProvider';
import { useConfig } from '@/providers/ConfigProvider';
import { useDebouncedValue, useDocumentTitle } from '@/hooks/useMisc';
import {
  useCancelOrder,
  useLiveOrder,
  useOrder,
  useSetPaymentMethod,
  useVerifyPayment,
} from '@/hooks/useOrders';
import { useWallet } from '@/hooks/useAccount';
import { PaymentStep } from '@/features/checkout/PaymentStep';
import {
  OrderProcessingOverlay,
  scrollPageToTop,
  useOrderProcessingHold,
} from '@/features/checkout/OrderProcessingOverlay';
import { ResultStep } from '@/features/checkout/ResultStep';
import { Button, ButtonLink } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { Skeleton, ErrorState } from '@/components/ui/Feedback';
import { ROUTES } from '@/lib/constants';
import { formatBs, formatUsd } from '@/lib/format';
import { cn, errorMessage, onlyDigits } from '@/lib/utils';
import type {
  CreateOrderResponse,
  Game,
  Order,
  SteamQuoteResponse,
  SteamSearchResponse,
  SteamStatusResponse,
} from '@/types/models';

const PHONE_PATTERN = /^[\d+\s()-]{7,20}$/;

const STEAM_SYNTHETIC_GAME: Game = {
  id: 'steam-gift',
  name: 'Steam Regalo Directo (VE)',
  shortName: 'Steam',
  apiGameId: 0,
  apiGameType: 'steam_gift',
  providerFamily: 'game_key',
  requiresPlayerData: true,
  manual: true,
  region: 'VE',
  regionCode: 'VE',
  regionLabel: 'Venezuela (USD-LATAM)',
  regionBadge: 'VE',
  isRegionRestricted: true,
  currencyLabel: 'Juego Steam',
  currencyIcon: '🎮',
  currencyIconUrl: '',
  playerFields: [],
  validatesPlayerId: false,
  playerIdLabel: 'Código de Amigo Steam',
  playerIdPattern: '^\\d{4,15}$',
  playerIdHelp: 'Steam → Amigos → Añadir amigo → Tu código de amigo',
  howToFindId: ['Abre Steam', 'Ve a Amigos → Añadir un amigo', 'Copia Tu código de amigo'],
  logoUrl: '',
  coverUrl: '',
  accentColor: '#38bdf8',
  accentColorSecondary: '#6366f1',
  sortOrder: 0,
  active: true,
  productCount: 1,
  createdAt: 0,
  updatedAt: 0,
};

export function SteamPage() {
  useDocumentTitle('Cotizador de Juegos de Steam · Refill Store');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user, me, signInWithGoogle } = useAuth();
  const { config } = useConfig();

  const resumeOrderId = searchParams.get('orden');
  const initialAppIdParam = searchParams.get('appId');
  const initialAppId =
    initialAppIdParam && /^\d{1,10}$/.test(initialAppIdParam)
      ? Number.parseInt(initialAppIdParam, 10)
      : null;

  const [queryText, setQueryText] = useState('');
  const debouncedQuery = useDebouncedValue(queryText.trim(), 400);
  const [selectedAppId, setSelectedAppId] = useState<number | null>(initialAppId);

  const [steamFriendCode, setSteamFriendCode] = useState('');
  const [whatsapp, setWhatsapp] = useState('');
  const [regionConfirmed, setRegionConfirmed] = useState(false);
  const [showFriendCodeHelp, setShowFriendCodeHelp] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [step, setStep] = useState<'quote' | 'payment' | 'result'>(
    resumeOrderId ? 'payment' : 'quote'
  );
  const [orderData, setOrderData] = useState<CreateOrderResponse | null>(null);
  const [finalOrder, setFinalOrder] = useState<Order | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [timeoutPendingAt, setTimeoutPendingAt] = useState<number | null>(null);
  const [attempts, setAttempts] = useState(0);

  const resumedRef = useRef<string | null>(null);
  const resumed = useOrder(resumeOrderId ?? undefined);
  const verifyPayment = useVerifyPayment(orderData?.order.id);
  const setPaymentMethod = useSetPaymentMethod(orderData?.order.id);
  const cancelOrder = useCancelOrder();
  const wallet = useWallet();
  const liveOrder = useLiveOrder(finalOrder?.id, finalOrder ?? undefined);
  const { holdStatus, finishWithHold, clearHold } = useOrderProcessingHold();

  const maxAttempts = config?.checkout.maxVerifyAttempts ?? 5;

  // Garantiza que la vista arranque en el tope al pasar al paso de resultado.
  useEffect(() => {
    if (step !== 'result') return undefined;
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
    ) {
      document.activeElement.blur();
    }
    return scrollPageToTop();
  }, [step]);

  // Precargar WhatsApp del perfil cuando exista.
  useEffect(() => {
    if (!whatsapp && me?.profile?.phone) {
      setWhatsapp(me.profile.phone);
    }
  }, [me?.profile?.phone, whatsapp]);

  // Restaurar orden pendiente desde `?orden=...`.
  useEffect(() => {
    if (!resumeOrderId || !resumed.data || resumedRef.current === resumeOrderId) return;
    resumedRef.current = resumeOrderId;
    const { order, payment } = resumed.data;
    if (['awaiting_payment', 'payment_rejected'].includes(order.status)) {
      setOrderData({ order, payment });
      setAttempts(order.payment?.attempts ?? 0);
      setStep('payment');
    } else {
      setFinalOrder(order);
      setStep('result');
    }
  }, [resumeOrderId, resumed.data]);

  const statusQuery = useQuery({
    queryKey: ['steam', 'status'],
    queryFn: () => api.get<SteamStatusResponse>('/steam/status', { anonymous: true }),
    staleTime: 30_000,
  });

  const searchQuery = useQuery({
    queryKey: ['steam', 'search', debouncedQuery.toLowerCase()],
    queryFn: () =>
      api.get<SteamSearchResponse>(
        `/steam/search?q=${encodeURIComponent(debouncedQuery)}`,
        { anonymous: true }
      ),
    enabled: debouncedQuery.length >= 2,
    staleTime: 5 * 60_000,
  });

  const quoteQuery = useQuery({
    queryKey: ['steam', 'quote', selectedAppId],
    queryFn: () =>
      api.get<SteamQuoteResponse>(`/steam/quote/${selectedAppId}`, { anonymous: true }),
    enabled: selectedAppId !== null,
    staleTime: 30_000,
  });

  const createSteamOrder = useMutation({
    mutationFn: (payload: {
      appId: number;
      steamFriendCode: string;
      whatsapp: string;
      regionConfirmed: true;
      paymentMethod: 'pagomovil_bdv';
    }) => api.post<CreateOrderResponse>('/orders/steam-gift', payload),
    onSuccess: (data) => {
      setOrderData(data);
      setAttempts(0);
      setVerifyError(null);
      setStep('payment');
      void queryClient.invalidateQueries({ queryKey: ['steam', 'status'] });
      void queryClient.invalidateQueries({ queryKey: ['steam', 'quote', data.order.steamAppId] });
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      setSearchParams({ orden: data.order.id }, { replace: true });
    },
  });

  const handleSelectGame = (appId: number) => {
    setSelectedAppId(appId);
    setFormError(null);
    setRegionConfirmed(false);
    setSearchParams({ appId: String(appId) }, { replace: true });
    setTimeout(() => {
      document.getElementById('steam-quote-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
  };

  const handleCreateOrder = async () => {
    if (!quoteQuery.data) return;
    setFormError(null);

    if (!user) {
      toast('Inicia sesión para crear tu orden de Pago Móvil.', { icon: '🔐' });
      try {
        await signInWithGoogle();
      } catch {
        // El usuario cerró el popup o prefiere /entrar.
      }
      return;
    }

    const cleanFriendCode = onlyDigits(steamFriendCode);
    if (!/^\d{4,15}$/.test(cleanFriendCode)) {
      setFormError('Ingresa un Código de Amigo de Steam válido (solo dígitos, entre 4 y 15).');
      return;
    }
    const cleanPhone = whatsapp.trim();
    if (!PHONE_PATTERN.test(cleanPhone)) {
      setFormError('Ingresa un número de WhatsApp válido (ej: 04121234567).');
      return;
    }
    if (!regionConfirmed) {
      setFormError('Debes confirmar que tu cuenta de Steam es región Venezuela (USD-LATAM).');
      return;
    }

    createSteamOrder.mutate(
      {
        appId: quoteQuery.data.appId,
        steamFriendCode: cleanFriendCode,
        whatsapp: cleanPhone,
        regionConfirmed: true,
        paymentMethod: 'pagomovil_bdv',
      },
      {
        onError: (err) => {
          const msg = errorMessage(err);
          setFormError(msg);
          toast.error(msg);
        },
      }
    );
  };

  const handleVerifyPayment = (reference: string) => {
    if (!orderData) return;
    setVerifyError(null);
    verifyPayment.mutate(reference, {
      onSuccess: (res) => {
        finishWithHold(res.order.status, () => {
          setFinalOrder(res.order);
          setStep('result');
          toast.success('¡Pago verificado! Tu regalo de Steam quedó en cola.');
        });
      },
      onError: (err) => {
        clearHold();
        if (isGatewayTimeout(err)) {
          setTimeoutPendingAt(Date.now());
          const msg =
            'El banco está tardando en confirmar tu pago. No canceles esta orden ni crees otra: vuelve a tocar \'Ya pagué, verificar\' en 30–60 segundos.';
          setVerifyError(msg);
          toast(msg, { icon: '⏳' });
          return;
        }
        const nextAttempts =
          err instanceof ApiError && typeof err.details?.attempts === 'number'
            ? err.details.attempts
            : attempts + 1;
        setAttempts(nextAttempts);
        setVerifyError(errorMessage(err));
        if (err instanceof ApiError && err.code === 'provider_error') {
          setTimeoutPendingAt(Date.now());
        }
        if (err instanceof ApiError && err.code === 'payment_rejected' && !err.isRetryablePayment) {
          toast.error(errorMessage(err));
        }
      },
    });
  };

  const handleCancelOrder = () => {
    if (!orderData) return;
    cancelOrder.mutate(orderData.order.id, {
      onSuccess: () => {
        toast.success('Orden cancelada.');
        setOrderData(null);
        setStep('quote');
        setSearchParams(
          selectedAppId ? { appId: String(selectedAppId) } : {},
          { replace: true }
        );
        void queryClient.invalidateQueries({ queryKey: ['steam', 'status'] });
        if (selectedAppId) {
          void queryClient.invalidateQueries({ queryKey: ['steam', 'quote', selectedAppId] });
        }
      },
      onError: (err) => toast.error(errorMessage(err)),
    });
  };

  const activeQuota = quoteQuery.data ?? statusQuery.data;
  const remainingQuota = activeQuota?.remainingQuota ?? null;
  const dailyQuota = activeQuota?.dailyQuota ?? null;
  const deliveryEtaText =
    activeQuota?.deliveryEtaText ?? '15 min a 2 horas (horario 9:00 AM – 10:00 PM VET)';
  const quote = quoteQuery.data;
  const giftCard = quote?.recommendedGiftCard ?? null;

  // Pantalla de Pago Móvil (reutiliza exactamente el componente del checkout actual).
  if (step === 'payment' && orderData) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-6">
        <button
          type="button"
          onClick={() => navigate(ROUTES.orders)}
          className="mb-4 inline-flex items-center gap-1 text-sm text-slate-400 transition hover:text-white"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          Mis órdenes
        </button>

        <div className="mb-4 rounded-2xl border border-sky-500/30 bg-sky-950/25 px-4 py-3 text-sm">
          <p className="font-bold text-white">
            Regalo Steam: {orderData.order.steamGameName ?? orderData.order.productName}
          </p>
          <p className="mt-0.5 text-xs text-sky-200/80">
            Código de Amigo: <span className="font-mono font-bold text-white">{orderData.order.steamFriendCode ?? orderData.order.playerId}</span>
            {' · '}Orden <span className="font-mono">{orderData.order.code}</span>
          </p>
        </div>

        <PaymentStep
          data={orderData}
          transferEnabled={Boolean(config?.transfer?.enabled)}
          binancePayEnabled={Boolean(config?.binancePay?.enabled)}
          walletEnabled={false}
          walletBalanceUsd={wallet.data?.balanceUsd ?? 0}
          onPayWithWallet={() => {}}
          payingWithWallet={false}
          onMethodChange={(method) => {
            setPaymentMethod.mutate(method, {
              onSuccess: (next) => setOrderData(next),
              onError: (err) => toast.error(errorMessage(err)),
            });
          }}
          switchingMethod={setPaymentMethod.isPending}
          onVerify={handleVerifyPayment}
          verifying={verifyPayment.isPending}
          error={verifyError}
          onCancel={handleCancelOrder}
          cancelling={cancelOrder.isPending}
          attemptsLeft={Math.max(0, maxAttempts - attempts)}
          timeoutPendingAt={timeoutPendingAt}
        />
        <OrderProcessingOverlay
          open={verifyPayment.isPending || Boolean(holdStatus)}
          order={orderData.order}
          payment={orderData.payment}
          statusOverride={holdStatus}
          packageLabel={orderData.order.steamGameName ?? orderData.order.productName}
        />
      </div>
    );
  }

  // Pantalla de resultado tras verificar el pago.
  if (step === 'result' && (liveOrder ?? finalOrder)) {
    const order = (liveOrder ?? finalOrder)!;
    return (
      <div className="mx-auto max-w-2xl px-4 py-6">
        <ResultStep order={order} game={STEAM_SYNTHETIC_GAME} supportUrl={config?.supportUrl} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:py-8">
      {/* Navegación superior */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          to={ROUTES.home}
          className="inline-flex items-center gap-1 text-sm text-slate-400 transition hover:text-white"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          Volver al catálogo
        </Link>

        {remainingQuota !== null && dailyQuota !== null && (
          <span
            className={cn(
              'inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-bold',
              remainingQuota > 0
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
            )}
          >
            <span
              className={cn(
                'h-2 w-2 rounded-full',
                remainingQuota > 0 ? 'bg-emerald-400' : 'bg-amber-400'
              )}
              aria-hidden
            />
            Cupos hoy: {remainingQuota}/{dailyQuota}
          </span>
        )}
      </div>

      {/* Hero compacto */}
      <section className="neon-card relative overflow-hidden border-sky-500/30 bg-gradient-to-br from-[#0b1727] via-base-800 to-[#18122b] p-6 sm:p-8" data-surface="dark">
        <div className="pointer-events-none absolute -right-16 -top-16 h-56 w-56 rounded-full bg-sky-500/15 blur-3xl" aria-hidden />
        <div className="relative max-w-3xl">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-400/30 bg-sky-500/15 px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-sky-200">
            <Gift className="h-3.5 w-3.5" aria-hidden />
            Steam Venezuela · cc=VE (USD-LATAM)
          </span>
          <h1 className="mt-3 text-3xl font-black leading-tight text-white sm:text-4xl">
            Cotizador y Regalos de <span className="text-sky-400">Steam</span>
          </h1>
          <p className="mt-2 text-sm text-slate-300 sm:text-[1rem]">
            Busca cualquier juego de Steam, consulta su precio real en bolívares con Pago Móvil verificado o elige una Steam Wallet Gift Card con entrega instantánea 24/7.
          </p>

          <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-300">
            <span className="inline-flex items-center gap-1.5">
              <Clock className="h-3.5 w-3.5 text-sky-400" aria-hidden />
              {deliveryEtaText}
            </span>
            {statusQuery.data?.rate && (
              <span className="inline-flex items-center gap-1.5 tabular">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" aria-hidden />
                Tasa del día: <strong className="text-white">{formatBs(statusQuery.data.rate)}</strong>
              </span>
            )}
          </div>
        </div>
      </section>

      {/* Buscador con debounce (400 ms) */}
      <section className="space-y-4">
        <div className="relative">
          <Input
            label="Buscar juego en Steam"
            placeholder="Ej: Hollow Knight, Elden Ring, Stardew Valley, Terraria…"
            value={queryText}
            onChange={(event) => setQueryText(event.target.value)}
            leftIcon={<Search className="h-4 w-4 text-slate-400" aria-hidden />}
            rightSlot={
              searchQuery.isFetching ? (
                <Loader2 className="h-4 w-4 animate-spin text-sky-400" aria-hidden />
              ) : undefined
            }
          />
        </div>

        {/* Sugerencias rápidas cuando aún no han buscado */}
        {debouncedQuery.length < 2 && selectedAppId === null && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-slate-500">Populares:</span>
            {['Hollow Knight', 'Stardew Valley', 'Terraria', 'Elden Ring', 'Left 4 Dead 2'].map(
              (term) => (
                <button
                  key={term}
                  type="button"
                  onClick={() => setQueryText(term)}
                  className="rounded-full border border-base-600 bg-base-800 px-3 py-1 font-medium text-slate-300 transition hover:border-sky-400/50 hover:text-white"
                >
                  {term}
                </button>
              )
            )}
          </div>
        )}

        {/* Resultados */}
        {debouncedQuery.length >= 2 && (
          <div className="space-y-3">
            {searchQuery.isLoading ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {Array.from({ length: 6 }, (_, i) => (
                  <Skeleton key={i} className="h-24 rounded-2xl" />
                ))}
              </div>
            ) : searchQuery.isError ? (
              <ErrorState
                message={errorMessage(searchQuery.error)}
                action={
                  <Button variant="secondary" size="sm" onClick={() => void searchQuery.refetch()}>
                    Reintentar
                  </Button>
                }
              />
            ) : (searchQuery.data?.items ?? []).length === 0 ? (
              <div className="rounded-2xl border border-base-700 bg-base-800/60 p-6 text-center text-sm text-slate-400">
                No encontramos juegos en Steam para <strong className="text-white">"{debouncedQuery}"</strong>.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {searchQuery.data!.items.map((item) => {
                  const isSelected = selectedAppId === item.appId;
                  return (
                    <button
                      key={item.appId}
                      type="button"
                      onClick={() => handleSelectGame(item.appId)}
                      className={cn(
                        'neon-card group flex items-center gap-3 p-3 text-left transition-all',
                        isSelected
                          ? 'border-sky-400 bg-sky-500/10 ring-1 ring-sky-400/40'
                          : 'hover:-translate-y-0.5 hover:border-sky-400/50'
                      )}
                    >
                      <div className="relative h-14 w-28 shrink-0 overflow-hidden rounded-lg bg-base-900">
                        {item.image ? (
                          <img
                            src={item.image}
                            alt={item.name}
                            className="h-full w-full object-cover"
                            loading="lazy"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center text-xl">🎮</div>
                        )}
                        {item.discountPercent > 0 && (
                          <span className="absolute right-1 top-1 rounded bg-emerald-500 px-1.5 py-0.5 text-[10px] font-black text-slate-950">
                            -{item.discountPercent}%
                          </span>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <p className="line-clamp-1 text-sm font-bold text-white group-hover:text-sky-300">
                          {item.name}
                        </p>
                        {item.isFree ? (
                          <p className="mt-1 text-xs font-semibold text-emerald-400">Gratis</p>
                        ) : item.priceUsd !== null && item.priceBs !== null ? (
                          <div className="mt-0.5">
                            <p className="text-sm font-black tabular text-sky-300">
                              {formatBs(item.priceBs)}
                            </p>
                            <p className="flex items-center gap-1.5 text-[11px] tabular text-slate-400">
                              <span>{formatUsd(item.priceUsd)}</span>
                              {item.discountPercent > 0 && item.initialPriceUsd !== null && (
                                <span className="text-slate-600 line-through">
                                  Steam {formatUsd(item.initialPriceUsd)}
                                </span>
                              )}
                            </p>
                          </div>
                        ) : (
                          <p className="mt-1 text-xs text-slate-500">Sin precio VE</p>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Panel del juego seleccionado */}
      {selectedAppId !== null && (
        <section id="steam-quote-panel" className="scroll-mt-24 space-y-5">
          {quoteQuery.isLoading ? (
            <div className="grid gap-4 lg:grid-cols-5">
              <Skeleton className="h-96 rounded-2xl lg:col-span-3" />
              <Skeleton className="h-96 rounded-2xl lg:col-span-2" />
            </div>
          ) : quoteQuery.isError || !quote ? (
            <ErrorState
              title="No pudimos cotizar este juego"
              message={errorMessage(quoteQuery.error)}
              action={
                <Button variant="secondary" size="sm" onClick={() => void quoteQuery.refetch()}>
                  Reintentar
                </Button>
              }
            />
          ) : (
            <>
              {/* Ficha del juego */}
              <div className="neon-card overflow-hidden border-base-600 p-4 sm:p-5">
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
                  <div className="relative aspect-[460/215] w-full shrink-0 overflow-hidden rounded-xl bg-base-900 sm:w-64">
                    {quote.image ? (
                      <img
                        src={quote.image}
                        alt={quote.name}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-4xl">🎮</div>
                    )}
                    {quote.discountPercent > 0 && (
                      <span className="absolute left-2 top-2 rounded-md bg-emerald-500 px-2 py-0.5 text-xs font-black text-slate-950 shadow">
                        -{quote.discountPercent}% OFERTA
                      </span>
                    )}
                  </div>

                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-xl font-black text-white sm:text-2xl">{quote.name}</h2>
                      <a
                        href={quote.steamUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded-full border border-base-600 bg-base-900 px-2.5 py-0.5 text-[11px] font-semibold text-sky-300 hover:border-sky-400/50"
                      >
                        Steam AppID {quote.appId}
                        <ExternalLink className="h-3 w-3" aria-hidden />
                      </a>
                    </div>

                    {quote.shortDescription && (
                      <p className="line-clamp-2 text-xs text-slate-400 sm:text-sm">
                        {quote.shortDescription}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-bold',
                          quote.remainingQuota > 0
                            ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                            : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                        )}
                      >
                        Cupos hoy: {quote.remainingQuota}/{quote.dailyQuota}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-full border border-base-600 bg-base-900 px-2.5 py-1 text-slate-300">
                        <Clock className="h-3 w-3 text-sky-400" aria-hidden />
                        {quote.deliveryEtaText}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Comparador Opción A vs Opción B */}
              <div className="grid gap-4 lg:grid-cols-5">
                {/* Opción A — Regalo Directo */}
                <div
                  className={cn(
                    'neon-card flex flex-col justify-between p-5 lg:col-span-3',
                    quote.canGiftDirect
                      ? 'border-sky-500/45 shadow-lg shadow-sky-500/10'
                      : 'border-base-700 opacity-90'
                  )}
                >
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-sky-300">
                          <Sparkles className="h-3 w-3" aria-hidden />
                          Opción A · Más económico
                        </span>
                        <h3 className="mt-1.5 text-lg font-black text-white">
                          Regalo Directo en Steam (VE)
                        </h3>
                      </div>

                      {quote.priceUsd !== null && quote.priceBs !== null && (
                        <div className="text-right">
                          <p className="text-2xl font-black tabular text-sky-300">
                            {formatBs(quote.priceBs)}
                          </p>
                          <p className="text-xs tabular text-slate-400">
                            {formatUsd(quote.priceUsd)}{' '}
                            {quote.steamPriceUsd !== null && (
                              <span className="text-slate-500">
                                (Steam VE {formatUsd(quote.steamPriceUsd)})
                              </span>
                            )}
                          </p>
                        </div>
                      )}
                    </div>

                    {!quote.canGiftDirect ? (
                      <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-sm text-amber-100">
                        <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" aria-hidden />
                        <div>
                          <p className="font-bold">Regalo directo no disponible</p>
                          <p className="mt-0.5 text-xs text-amber-200/90">
                            {quote.reasonUnavailable}
                          </p>
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className="rounded-xl border border-sky-500/20 bg-sky-500/5 px-3 py-2 text-xs text-sky-100/90">
                          {quote.steamSenderHint}
                        </p>

                        <div className="space-y-3">
                          <div>
                            <div className="mb-1 flex items-center justify-between gap-2">
                              <label
                                htmlFor="steam-friend-code"
                                className="text-xs font-semibold text-slate-200"
                              >
                                Código de Amigo de Steam
                              </label>
                              <button
                                type="button"
                                onClick={() => setShowFriendCodeHelp((v) => !v)}
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-400 hover:underline"
                              >
                                <HelpCircle className="h-3.5 w-3.5" aria-hidden />
                                ¿Dónde lo veo?
                              </button>
                            </div>
                            <Input
                              id="steam-friend-code"
                              placeholder="Ej: 123456789 (solo números)"
                              inputMode="numeric"
                              value={steamFriendCode}
                              onChange={(event) =>
                                setSteamFriendCode(onlyDigits(event.target.value).slice(0, 15))
                              }
                            />
                            <p className="mt-1 text-[11px] text-slate-400">
                              Steam → Amigos → Añadir amigo → Tu código de amigo
                            </p>
                            {showFriendCodeHelp && (
                              <div className="mt-2 rounded-lg border border-sky-500/25 bg-base-900/80 p-2.5 text-[11px] text-slate-300">
                                Abre Steam en PC o en la app móvil, entra a{' '}
                                <strong className="text-white">Amigos → Añadir un amigo</strong> y copia el número bajo{' '}
                                <strong className="text-white">Tu código de amigo</strong>. No es tu nombre de usuario ni tu correo.
                              </div>
                            )}
                          </div>

                          <Input
                            id="steam-whatsapp"
                            label="WhatsApp (para avisarte al enviarlo)"
                            placeholder="Ej: 04121234567"
                            type="tel"
                            value={whatsapp}
                            onChange={(event) => setWhatsapp(event.target.value)}
                          />

                          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-base-600 bg-base-900/70 p-3 text-xs leading-relaxed text-slate-200 transition hover:border-sky-400/40">
                            <input
                              type="checkbox"
                              checked={regionConfirmed}
                              onChange={(event) => setRegionConfirmed(event.target.checked)}
                              className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-600 bg-base-800 text-sky-500 focus:ring-sky-500"
                            />
                            <span>
                              Confirmo que mi cuenta de Steam es región{' '}
                              <strong className="text-white">Venezuela (USD-LATAM)</strong>. Si está en otra región (EE. UU., Colombia, Argentina, etc.), Steam bloquea el regalo.
                            </span>
                          </label>

                          {formError && (
                            <p className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                              {formError}
                            </p>
                          )}
                        </div>
                      </>
                    )}
                  </div>

                  <div className="mt-5">
                    <Button
                      fullWidth
                      size="lg"
                      disabled={!quote.canGiftDirect || createSteamOrder.isPending}
                      loading={createSteamOrder.isPending}
                      onClick={() => void handleCreateOrder()}
                    >
                      {!quote.canGiftDirect
                        ? 'Regalo directo no disponible'
                        : user
                          ? `Pagar ${quote.priceBs ? formatBs(quote.priceBs) : ''} con Pago Móvil`
                          : 'Iniciar sesión y pagar con Pago Móvil'}
                    </Button>
                  </div>
                </div>

                {/* Opción B — Steam Wallet Gift Card (Entrega instantánea 24/7) */}
                <div
                  className={cn(
                    'neon-card flex flex-col justify-between p-5 lg:col-span-2',
                    !quote.canGiftDirect
                      ? 'border-emerald-400/70 bg-emerald-950/20 shadow-xl shadow-emerald-500/15 ring-1 ring-emerald-400/35'
                      : 'border-emerald-500/30 bg-emerald-950/10'
                  )}
                >
                  <div className="space-y-4">
                    <div>
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                        <Zap className="h-3 w-3" aria-hidden />
                        Opción B · Entrega instantánea 24/7
                      </span>
                      <h3 className="mt-1.5 text-lg font-black text-white">
                        Steam Wallet Gift Card
                      </h3>
                      <p className="mt-1 text-xs text-slate-300">
                        Canjeas el código al instante en tu cuenta Steam sin esperar solicitud de amistad ni cupos diarios.
                      </p>
                    </div>

                    {giftCard ? (
                      <div className="space-y-3 rounded-xl border border-emerald-500/25 bg-base-900/70 p-4">
                        <div className="flex items-center gap-3">
                          {giftCard.imageUrl ? (
                            <img
                              src={giftCard.imageUrl}
                              alt={giftCard.gameName}
                              className="h-14 w-14 rounded-lg object-cover"
                            />
                          ) : (
                            <div className="flex h-14 w-14 items-center justify-center rounded-lg bg-emerald-500/15 text-2xl">
                              💳
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-black text-white">
                              Steam Wallet ${giftCard.nominalUsd} USD
                            </p>
                            <p className="text-[11px] font-semibold text-emerald-300">
                              Región {giftCard.region}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-baseline justify-between border-t border-base-700 pt-3">
                          <span className="text-xs text-slate-400">Precio final</span>
                          <div className="text-right">
                            <p className="text-xl font-black tabular text-emerald-300">
                              {formatBs(giftCard.priceBs)}
                            </p>
                            <p className="text-[11px] tabular text-slate-400">
                              {formatUsd(giftCard.priceUsd)}
                            </p>
                          </div>
                        </div>

                        <p className="flex items-start gap-1.5 text-[11px] text-slate-300">
                          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden />
                          <span>
                            {giftCard.coversFullPrice
                              ? `Cubre el precio del juego ($${quote.steamPriceUsd?.toFixed(2)} USD) y te queda saldo extra en tu cartera Steam.`
                              : `Es la Gift Card más alta disponible actualmente ($${giftCard.nominalUsd} USD).`}
                          </span>
                        </p>
                      </div>
                    ) : (
                      <div className="rounded-xl border border-base-700 bg-base-900/60 p-4 text-xs text-slate-400">
                        No hay tarjetas Steam Wallet activas en este momento.
                      </div>
                    )}
                  </div>

                  {giftCard && (
                    <div className="mt-5 space-y-2">
                      <ButtonLink
                        to={giftCard.checkoutPath}
                        variant="success"
                        fullWidth
                        size="lg"
                        rightIcon={<ArrowRight className="h-4 w-4" aria-hidden />}
                      >
                        Comprar Gift Card al instante
                      </ButtonLink>
                      <Link
                        to={giftCard.gamePath}
                        className="block text-center text-xs font-medium text-slate-400 transition hover:text-emerald-300"
                      >
                        Ver otras denominaciones de {giftCard.gameName} →
                      </Link>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      )}
    </div>
  );
}
