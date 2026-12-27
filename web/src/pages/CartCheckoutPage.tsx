/**
 * Checkout del Carrito Global (`/carrito`).
 * Permite pagar múltiples productos de uno o varios juegos en una sola orden
 * con 1 sola cuenta (`playerId`/`serverId`) por juego y soporte mixto auto + manual.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  BadgeCheck,
  CheckCircle2,
  ChevronLeft,
  Info,
  Loader2,
  Minus,
  Plus,
  ShoppingCart,
  Sparkles,
  Tag,
  Trash2,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { api, ApiError, isFazerCardsStorefront } from '@/lib/api';
import { useAuth } from '@/providers/AuthProvider';
import { useCart, createEmptyGameAccount, type CartGameAccount, type CartItem } from '@/providers/CartProvider';
import { useConfig } from '@/providers/ConfigProvider';
import { useGameCatalog } from '@/hooks/useCatalog';
import { useWallet } from '@/hooks/useAccount';
import {
  useCancelOrder,
  useCartPricePreview,
  useCreateCartOrder,
  useOrder,
  usePayWithWallet,
  useSetPaymentMethod,
  useVerifyPayment,
} from '@/hooks/useOrders';
import { useDocumentTitle } from '@/hooks/useMisc';
import {
  PlayerFields,
  cleanValues,
  fieldsAreValid,
  gameFields,
} from '@/features/catalog/PlayerFields';
import { resolveFazerValidationCategory } from '@/features/catalog/validation';
import { PaymentStep } from '@/features/checkout/PaymentStep';
import { OpenOrdersDialog } from '@/features/checkout/OpenOrdersDialog';
import { WalletMixControl } from '@/features/checkout/WalletMixControl';
import { Button, ButtonLink } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { EmptyState, FullPageLoader } from '@/components/ui/Feedback';
import { ROUTES } from '@/lib/constants';
import { readCreatorCode } from '@/lib/creatorCode';
import { formatBs, formatUsd } from '@/lib/format';
import { cn, errorMessage } from '@/lib/utils';
import type { CreateOrderResponse, PricePreview } from '@/types/models';

const PHONE_PATTERN = /^[\d+\s()-]{7,20}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

interface GameGroup {
  gameId: string;
  gameName: string;
  gameSlug: string;
  gameImage: string;
  items: CartItem[];
}

function isGatewayTimeout(error: unknown): boolean {
  return error instanceof ApiError && [502, 503, 504].includes(error.status);
}

interface CartGameCardProps {
  group: GameGroup;
  account: CartGameAccount;
  onUpdateAccount: (patch: Partial<CartGameAccount>) => void;
  onUpdateQty: (productId: string, qty: number) => void;
  onRemove: (productId: string) => void;
  toBs: (usd: number) => number;
  onValidityChange: (gameId: string, valid: boolean, reason: string | null) => void;
}

function CartGameCard({
  group,
  account,
  onUpdateAccount,
  onUpdateQty,
  onRemove,
  toBs,
  onValidityChange,
}: CartGameCardProps) {
  const catalogQuery = useGameCatalog(group.gameSlug);
  const game = catalogQuery.data?.game ?? null;
  const fields = useMemo(() => gameFields(game), [game]);
  const [verifying, setVerifying] = useState(false);

  const anyRequiresEmail = group.items.some((item) => item.requiresDeliveryEmail === true);
  const anyNeedsPhone = group.items.some(
    (item) => item.fulfillmentType === 'manual' && item.manualFlow === 'phone'
  );
  const anyManual = group.items.some((item) => item.fulfillmentType === 'manual');
  const needsAccountId = useMemo(() => {
    const anyItemNeedsPlayer = group.items.some(
      (item) => item.requiresDeliveryEmail !== true && item.requiresPlayerData !== false
    );
    if (!anyItemNeedsPlayer) return false;
    if (game) {
      return game.requiresPlayerData !== false && fields.length > 0;
    }
    return true;
  }, [group.items, game, fields.length]);

  const primaryFieldKey =
    fields.find((f) => f.providerField === 'player_id')?.key ?? fields[0]?.key ?? 'playerId';
  const secondaryFieldKey = fields.find((f) => f.providerField === 'player_id2')?.key ?? null;

  const syncedValues = useMemo(() => {
    const base: Record<string, string> = { ...(account.playerFields ?? {}) };
    if (account.playerId && !base[primaryFieldKey]) {
      base[primaryFieldKey] = account.playerId;
    }
    if (account.serverId && secondaryFieldKey && !base[secondaryFieldKey]) {
      base[secondaryFieldKey] = account.serverId;
    }
    return base;
  }, [account.playerFields, account.playerId, account.serverId, primaryFieldKey, secondaryFieldKey]);

  const validationCategory = useMemo(() => resolveFazerValidationCategory(game), [game]);
  const supportsVerification =
    game?.provider === 'centralone'
      ? game.requiresPlayerData !== false && game.validatesPlayerId === true
      : Boolean(validationCategory && isFazerCardsStorefront());

  const accountValid = useMemo(() => {
    if (needsAccountId) {
      if (game && fields.length > 0) {
        if (!fieldsAreValid(fields, syncedValues)) {
          return { ok: false, reason: `Completa los datos de cuenta para ${group.gameName}.` };
        }
      } else if (!account.playerId.trim()) {
        return { ok: false, reason: `Ingresa tu ID para ${group.gameName}.` };
      }
    }
    if (anyRequiresEmail && !EMAIL_PATTERN.test(account.deliveryEmail.trim())) {
      return { ok: false, reason: `Ingresa un correo válido para ${group.gameName}.` };
    }
    if (anyNeedsPhone && !PHONE_PATTERN.test(account.contactPhone.trim())) {
      return { ok: false, reason: `Ingresa un teléfono válido para ${group.gameName}.` };
    }
    return { ok: true, reason: null };
  }, [needsAccountId, game, fields, syncedValues, group.gameName, account, anyRequiresEmail, anyNeedsPhone]);

  useEffect(() => {
    onValidityChange(group.gameId, accountValid.ok, accountValid.reason);
  }, [group.gameId, accountValid.ok, accountValid.reason, onValidityChange]);

  const handlePlayerFieldsChange = (nextValues: Record<string, string>) => {
    const nextPrimary = (nextValues[primaryFieldKey] ?? '').trim();
    const nextSecondary = secondaryFieldKey ? (nextValues[secondaryFieldKey] ?? '').trim() : '';
    onUpdateAccount({
      playerFields: nextValues,
      playerId: nextPrimary,
      serverId: nextSecondary,
      verified: false,
      playerNickname: '',
    });
  };

  const handleVerifyPlayer = async () => {
    if (!game) return;
    const pid = (syncedValues[primaryFieldKey] ?? '').trim();
    const zid = secondaryFieldKey ? (syncedValues[secondaryFieldKey] ?? '').trim() : undefined;
    if (!pid) {
      toast.error(`Ingresa tu ID de ${game.name} antes de verificar.`);
      return;
    }
    setVerifying(true);
    try {
      const result = await api.post<{
        valid: boolean;
        playerName: string | null;
        message?: string;
      }>(`/games/${encodeURIComponent(game.id)}/validate-player`, {
        playerId: pid,
        zoneId: zid || undefined,
        fields: cleanValues(fields, syncedValues),
        productId: group.items[0]?.productId,
      });
      if (!result.valid) {
        onUpdateAccount({ verified: false, playerNickname: '' });
        toast.error(result.message || `No pudimos confirmar este ID de ${game.name}.`);
        return;
      }
      onUpdateAccount({
        verified: true,
        playerNickname: result.playerName ?? '',
      });
      toast.success(
        result.playerName
          ? `Cuenta verificada: ${result.playerName}`
          : `Cuenta de ${game.name} verificada.`
      );
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setVerifying(false);
    }
  };

  return (
    <section className="card space-y-4">
      <div className="flex items-center justify-between gap-3 border-b border-base-600/80 pb-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {group.gameImage && (
            <img
              src={group.gameImage}
              alt=""
              className="h-9 w-9 shrink-0 rounded-xl object-cover"
            />
          )}
          <div className="min-w-0">
            <h2 className="truncate text-base font-bold text-white">{group.gameName}</h2>
            <p className="text-xs text-slate-400">
              {group.items.length} {group.items.length === 1 ? 'producto' : 'productos'} · 1 cuenta compartida
            </p>
          </div>
        </div>
        <Link
          to={ROUTES.game(group.gameSlug)}
          className="shrink-0 text-xs font-semibold text-neon-crimson hover:underline"
        >
          Agregar más
        </Link>
      </div>

      {/* Formulario único de cuenta por juego */}
      {needsAccountId && (
        <div className="space-y-3 rounded-xl border border-base-600 bg-base-900/60 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-300">
              Datos de tu cuenta de {group.gameName}
            </p>
            {account.verified && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                <BadgeCheck className="h-3.5 w-3.5" aria-hidden />
                {account.playerNickname || 'Verificado'}
              </span>
            )}
          </div>

          {game && fields.length > 0 ? (
            <PlayerFields
              fields={fields}
              values={syncedValues}
              onChange={handlePlayerFieldsChange}
              showErrors={Boolean(account.playerId.trim() || account.serverId.trim())}
              idPrefix={`cart-${group.gameId}`}
            />
          ) : (
            <Input
              label={`ID de ${group.gameName}`}
              placeholder="Ej: 123456789"
              value={account.playerId}
              onChange={(e) =>
                onUpdateAccount({
                  playerId: e.target.value,
                  verified: false,
                  playerNickname: '',
                })
              }
            />
          )}

          {supportsVerification && (
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                variant="outline"
                loading={verifying}
                onClick={handleVerifyPlayer}
                leftIcon={<BadgeCheck className="h-3.5 w-3.5" aria-hidden />}
              >
                Verificar ID
              </Button>
            </div>
          )}
        </div>
      )}

      {anyRequiresEmail && (
        <Input
          label="Correo de entrega"
          type="email"
          placeholder="tucorreo@gmail.com"
          value={account.deliveryEmail}
          onChange={(e) => onUpdateAccount({ deliveryEmail: e.target.value })}
          hint="Correo donde recibirás o se activará este producto manual."
        />
      )}

      {anyNeedsPhone && (
        <Input
          label="Teléfono / WhatsApp de contacto"
          type="tel"
          placeholder="0412-1234567"
          value={account.contactPhone}
          onChange={(e) => onUpdateAccount({ contactPhone: e.target.value })}
          hint="Nuestro equipo te escribirá aquí para completar la entrega manual."
        />
      )}

      {anyManual && (
        <Input
          label="Datos adicionales / nota manual (opcional)"
          placeholder="Ej: perfil deseado, horario o indicación para el asesor"
          value={account.manualData.nota ?? ''}
          onChange={(e) =>
            onUpdateAccount({
              manualData: { ...account.manualData, nota: e.target.value },
            })
          }
        />
      )}

      {/* Paquetes del juego */}
      <ul className="divide-y divide-base-600/70 rounded-xl border border-base-600 bg-base-900/40">
        {group.items.map((item) => {
          const isUnique = item.maxQuantity === 1;
          return (
            <li key={item.productId} className="flex flex-wrap items-center justify-between gap-3 p-3.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <p className="text-sm font-semibold text-white">{item.productName}</p>
                  <span
                    className={cn(
                      'rounded-full border px-2 py-0.5 text-[10px] font-semibold',
                      item.fulfillmentType === 'manual'
                        ? 'border-amber-500/30 bg-amber-500/15 text-amber-300'
                        : 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                    )}
                  >
                    {item.fulfillmentType === 'manual' ? 'Manual' : 'Automático'}
                  </span>
                  {isUnique && (
                    <span className="rounded-full border border-base-500 bg-base-700 px-2 py-0.5 text-[10px] font-semibold text-slate-300">
                      Máx. 1
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs tabular text-slate-400">
                  {formatUsd(item.unitPriceUsd)} c/u · {formatBs(toBs(item.unitPriceUsd * item.quantity))}
                </p>
              </div>

              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1 rounded-xl border border-base-600 bg-base-800 p-0.5">
                  <button
                    type="button"
                    onClick={() => onUpdateQty(item.productId, item.quantity - 1)}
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
                    onClick={() => onUpdateQty(item.productId, item.quantity + 1)}
                    disabled={item.quantity >= item.maxQuantity}
                    title={isUnique ? 'Máx. 1 unidad por orden' : undefined}
                    className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-300 transition hover:bg-base-700 disabled:opacity-30"
                    aria-label={`Añadir una unidad de ${item.productName}`}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </div>

                <span className="min-w-[60px] text-right text-sm font-bold tabular text-white">
                  {formatUsd(item.unitPriceUsd * item.quantity)}
                </span>

                <button
                  type="button"
                  onClick={() => onRemove(item.productId)}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition hover:bg-red-500/10 hover:text-red-300"
                  aria-label={`Eliminar ${item.productName}`}
                >
                  <Trash2 className="h-4 w-4" aria-hidden />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function CartCheckoutPage() {
  useDocumentTitle('Checkout del carrito');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const resumeOrderId = searchParams.get('orden') ?? undefined;

  const { user, signInWithGoogle } = useAuth();
  const { config, toBs } = useConfig();
  const wallet = useWallet();
  const cart = useCart();

  const createCartOrder = useCreateCartOrder();
  const cartPreview = useCartPricePreview();
  const resumeQuery = useOrder(resumeOrderId);

  const [orderData, setOrderData] = useState<CreateOrderResponse | null>(null);
  const [attempts, setAttempts] = useState(0);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [timeoutPendingAt, setTimeoutPendingAt] = useState<number | null>(null);
  const [openOrdersVisible, setOpenOrdersVisible] = useState(false);

  const [couponInput, setCouponInput] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState('');
  const [creatorCode, setCreatorCode] = useState(() => readCreatorCode());
  const [paymentMethod, setPaymentMethod] = useState<'pagomovil_bdv' | 'transfer' | 'binance_pay'>(
    'pagomovil_bdv'
  );
  const [useWalletChecked, setUseWalletChecked] = useState(false);
  const [walletAmountUsd, setWalletAmountUsd] = useState<number | undefined>(undefined);
  const [customerNote, setCustomerNote] = useState('');
  const [preview, setPreview] = useState<PricePreview | null>(null);
  const [gameValidity, setGameValidity] = useState<Record<string, { ok: boolean; reason: string | null }>>({});

  const activeOrderId = orderData?.order.id ?? resumeOrderId;
  const verifyPayment = useVerifyPayment(activeOrderId);
  const cancelOrder = useCancelOrder();
  const setOrderPaymentMethod = useSetPaymentMethod(activeOrderId);
  const payWithWallet = usePayWithWallet(activeOrderId);

  const maxAttempts = config?.checkout.maxVerifyAttempts ?? 5;

  // Retomar una orden de carrito pendiente desde ?orden=
  useEffect(() => {
    if (!resumeOrderId || !resumeQuery.data || orderData) return;
    const { order, payment } = resumeQuery.data;
    if (['awaiting_payment', 'payment_rejected'].includes(order.status)) {
      setOrderData({ order, payment });
    } else {
      navigate(ROUTES.order(order.id), { replace: true });
    }
  }, [resumeOrderId, resumeQuery.data, orderData, navigate]);

  const groups = useMemo<GameGroup[]>(() => {
    const map = new Map<string, GameGroup>();
    for (const item of cart.items) {
      const existing = map.get(item.gameId);
      if (existing) {
        existing.items.push(item);
      } else {
        map.set(item.gameId, {
          gameId: item.gameId,
          gameName: item.gameName,
          gameSlug: item.gameSlug,
          gameImage: item.gameImage,
          items: [item],
        });
      }
    }
    return [...map.values()];
  }, [cart.items]);

  const handleValidityChange = useMemo(
    () => (gameId: string, ok: boolean, reason: string | null) => {
      setGameValidity((prev) => {
        if (prev[gameId]?.ok === ok && prev[gameId]?.reason === reason) return prev;
        return { ...prev, [gameId]: { ok, reason } };
      });
    },
    []
  );

  // Actualizar preview del servidor cuando cambia carrito, cupón, creador o saldo.
  useEffect(() => {
    if (!user || cart.items.length === 0 || orderData || resumeOrderId) {
      setPreview(null);
      return;
    }
    const timer = window.setTimeout(() => {
      cartPreview.mutate(
        {
          items: cart.items.map((item) => ({
            productId: item.productId,
            gameId: item.gameId,
            quantity: item.quantity,
            playerId: cart.accountsByGame[item.gameId]?.playerId?.trim() || null,
          })),
          couponCode: appliedCoupon.trim() || null,
          creatorCode: creatorCode.trim() || null,
          useWallet: useWalletChecked,
          ...(useWalletChecked && walletAmountUsd !== undefined ? { walletAmountUsd } : {}),
        },
        {
          onSuccess: (data) => setPreview(data),
          onError: () => setPreview(null),
        }
      );
    }, 300);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    user,
    cart.items,
    appliedCoupon,
    creatorCode,
    useWalletChecked,
    walletAmountUsd,
    orderData,
    resumeOrderId,
  ]);

  const invalidGameEntry = useMemo(() => {
    for (const group of groups) {
      const entry = gameValidity[group.gameId];
      if (!entry || !entry.ok) {
        return entry?.reason ?? `Completa los datos requeridos para ${group.gameName}.`;
      }
    }
    return null;
  }, [groups, gameValidity]);

  const eligibleCouponGameLabel = useMemo(() => {
    if (!preview?.couponCode || !preview.eligibleCouponGameIds?.length) return null;
    if (preview.eligibleCouponGameIds.length >= groups.length) return null;
    const nameMap = new Map(groups.map((g) => [g.gameId, g.gameName]));
    return preview.eligibleCouponGameIds
      .map((gid) => nameMap.get(gid) ?? gid)
      .join(', ');
  }, [preview, groups]);

  const handleSubmitOrder = () => {
    if (!user) {
      void signInWithGoogle().catch((err) => toast.error(errorMessage(err)));
      return;
    }
    if (invalidGameEntry) {
      toast.error(invalidGameEntry);
      return;
    }

    const firstAccountWithPhone = groups
      .map((g) => cart.accountsByGame[g.gameId]?.contactPhone?.trim() || '')
      .find(Boolean);
    const firstAccountWithEmail = groups
      .map((g) => cart.accountsByGame[g.gameId]?.deliveryEmail?.trim() || '')
      .find(Boolean);

    createCartOrder.mutate(
      {
        items: cart.items.map((item) => {
          const acc = cart.accountsByGame[item.gameId] ?? createEmptyGameAccount();
          const cleanedNote = acc.manualData?.nota?.trim();
          const manualData =
            cleanedNote || Object.keys(acc.manualData ?? {}).length > 0
              ? Object.fromEntries(
                  Object.entries(acc.manualData ?? {}).filter(([, v]) => v.trim().length > 0)
                )
              : null;
          return {
            gameId: item.gameId,
            productId: item.productId,
            quantity: item.quantity,
            ...(Object.keys(acc.playerFields ?? {}).length > 0
              ? { playerFields: acc.playerFields }
              : {}),
            ...(acc.playerId.trim() ? { playerId: acc.playerId.trim() } : {}),
            ...(acc.serverId.trim() ? { serverId: acc.serverId.trim() } : {}),
            ...(acc.playerNickname.trim() ? { playerNickname: acc.playerNickname.trim() } : {}),
            ...(item.requiresDeliveryEmail && acc.deliveryEmail.trim()
              ? { deliveryEmail: acc.deliveryEmail.trim() }
              : {}),
            ...(acc.contactPhone.trim() ? { contactPhone: acc.contactPhone.trim() } : {}),
            ...(manualData && Object.keys(manualData).length > 0 ? { manualData } : {}),
          };
        }),
        couponCode: (preview?.couponCode ?? appliedCoupon.trim()) || null,
        clientPlatform: 'web',
        creatorCode: creatorCode.trim() || null,
        paymentMethod,
        contactPhone: firstAccountWithPhone || null,
        deliveryEmail: firstAccountWithEmail || null,
        useWallet: useWalletChecked,
        ...(useWalletChecked && walletAmountUsd !== undefined ? { walletAmountUsd } : {}),
        customerNote: customerNote.trim() || null,
      },
      {
        onSuccess: (data) => {
          cart.clearCart();
          setOrderData(data);
          setAttempts(0);
          setVerifyError(null);
          navigate(`${ROUTES.cart}?orden=${data.order.id}`, { replace: true });

          if (data.payment.amountBs <= 0 || data.payment.amountUsd <= 0) {
            toast.success('¡Orden pagada con tus RefillCoins!');
            navigate(ROUTES.order(data.order.id), { replace: true });
          }
        },
        onError: (error) => {
          if (
            error instanceof ApiError &&
            (error.details as { code?: string } | undefined)?.code === 'too_many_open_orders'
          ) {
            setOpenOrdersVisible(true);
          } else {
            toast.error(errorMessage(error));
          }
        },
      }
    );
  };

  const handleVerify = (reference: string) => {
    setVerifyError(null);
    verifyPayment.mutate(reference, {
      onSuccess: (result) => {
        if (result.order.status === 'completed') {
          toast.success('¡Recarga entregada!');
        } else if (result.order.status === 'awaiting_manual') {
          toast.success('Pago verificado. Revisa el estado de tus ítems.');
        }
        navigate(ROUTES.order(result.order.id), { replace: true });
      },
      onError: (error) => {
        if (isGatewayTimeout(error) && orderData) {
          toast('Tu pago está en proceso. Te avisamos aquí mismo en unos segundos.', {
            icon: '⏳',
          });
          navigate(ROUTES.order(orderData.order.id), { replace: true });
          return;
        }
        setAttempts((c) => c + 1);
        const msg = errorMessage(error);
        setVerifyError(msg);
        const detalles = (error as ApiError)?.details ?? {};
        if (orderData && (typeof detalles.expiresAt === 'number' || typeof detalles.paidBs === 'number')) {
          setOrderData({
            ...orderData,
            payment: {
              ...orderData.payment,
              ...(typeof detalles.expiresAt === 'number' ? { expiresAt: detalles.expiresAt } : {}),
              ...(typeof detalles.paidBs === 'number' ? { paidBs: detalles.paidBs } : {}),
              ...(typeof detalles.pendingBs === 'number' ? { amountBs: detalles.pendingBs } : {}),
            },
          });
        }
        if (error instanceof ApiError && error.code === 'provider_error') {
          setTimeoutPendingAt(Date.now());
        }
        toast.error(msg);
      },
    });
  };

  const handleCancel = () => {
    if (!orderData) return;
    cancelOrder.mutate(orderData.order.id, {
      onSuccess: () => {
        toast.success('Orden cancelada.');
        navigate(ROUTES.orders);
      },
      onError: (err) => toast.error(errorMessage(err)),
    });
  };

  if (resumeOrderId && resumeQuery.isLoading && !orderData) {
    return <FullPageLoader label="Cargando tu orden…" />;
  }

  if (orderData) {
    return (
      <div className="mx-auto max-w-lg px-4 pb-12 pt-4">
        <Link
          to={ROUTES.order(orderData.order.id)}
          className="mb-4 inline-flex items-center gap-1 text-sm text-slate-400 transition hover:text-white"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          Ver detalle de la orden {orderData.order.code}
        </Link>
        <PaymentStep
          data={orderData}
          transferEnabled={config?.transfer?.enabled ?? false}
          binancePayEnabled={config?.binancePay?.enabled ?? false}
          walletEnabled={wallet.data?.enabled ?? false}
          walletBalanceUsd={wallet.data?.balanceUsd ?? 0}
          payingWithWallet={payWithWallet.isPending}
          onPayWithWallet={() =>
            payWithWallet.mutate(undefined, {
              onSuccess: (result) => {
                toast.success('¡Pagado con RefillCoins!');
                navigate(ROUTES.order(result.order.id), { replace: true });
              },
              onError: (err) => toast.error(errorMessage(err)),
            })
          }
          switchingMethod={setOrderPaymentMethod.isPending}
          onMethodChange={(method) =>
            setOrderPaymentMethod.mutate(method, {
              onSuccess: (data) => setOrderData(data),
              onError: (err) => toast.error(errorMessage(err)),
            })
          }
          onVerify={handleVerify}
          verifying={verifyPayment.isPending}
          error={verifyError}
          onCancel={handleCancel}
          cancelling={cancelOrder.isPending}
          attemptsLeft={Math.max(0, maxAttempts - attempts)}
          timeoutPendingAt={timeoutPendingAt}
        />
      </div>
    );
  }

  if (cart.items.length === 0) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-12">
        <EmptyState
          icon={<ShoppingCart className="h-7 w-7" aria-hidden />}
          title="Tu carrito está vacío"
          description="Explora el catálogo y agrega uno o varios productos para pagarlos en una sola orden."
          action={<ButtonLink to={ROUTES.home}>Explorar catálogo</ButtonLink>}
        />
      </div>
    );
  }

  const effectiveTotalUsd = preview?.totalUsd ?? cart.subtotalUsd;
  const effectiveDueUsd = preview?.amountDueUsd ?? effectiveTotalUsd;
  const effectiveBs = preview?.totalBs ?? toBs(effectiveDueUsd);

  return (
    <div className="mx-auto max-w-5xl px-4 py-6 pb-16">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-neon-red/15 text-neon-red">
            <ShoppingCart className="h-5 w-5" aria-hidden />
          </span>
          <div>
            <h1 className="text-xl font-bold text-white">Checkout del carrito</h1>
            <p className="text-sm text-slate-400">
              {cart.totalUnits} {cart.totalUnits === 1 ? 'unidad' : 'unidades'} en {groups.length}{' '}
              {groups.length === 1 ? 'juego' : 'juegos'}
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          leftIcon={<Trash2 className="h-4 w-4" aria-hidden />}
          onClick={cart.clearCart}
        >
          Vaciar carrito
        </Button>
      </div>

      {cart.isMixed && (
        <div className="mb-5 flex gap-2.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-100">
          <Info className="mt-0.5 h-5 w-5 shrink-0 text-amber-300" aria-hidden />
          <p>
            Los productos automáticos se entregan al instante al verificar tu pago; los manuales
            los completa nuestro equipo y podrás seguir cada ítem desde tu orden.
          </p>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[1fr_360px] lg:items-start">
        <div className="space-y-4">
          {groups.map((group) => (
            <CartGameCard
              key={group.gameId}
              group={group}
              account={cart.accountsByGame[group.gameId] ?? createEmptyGameAccount()}
              onUpdateAccount={(patch) => cart.setGameAccount(group.gameId, patch)}
              onUpdateQty={cart.updateQuantity}
              onRemove={cart.removeItem}
              toBs={toBs}
              onValidityChange={handleValidityChange}
            />
          ))}
        </div>

        {/* Resumen y pago */}
        <aside className="card space-y-4 lg:sticky lg:top-20">
          <h2 className="text-base font-bold text-white">Resumen de pago</h2>

          {/* Cupón */}
          {config?.features.couponsEnabled !== false && (
            <div className="space-y-1.5">
              <div className="flex gap-2">
                <div className="flex-1">
                  <Input
                    label="Cupón de descuento"
                    placeholder="EJ: FREEFIRE10"
                    value={couponInput}
                    onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                    leftIcon={<Tag className="h-4 w-4" aria-hidden />}
                  />
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  className="mt-6 h-11 shrink-0"
                  onClick={() => setAppliedCoupon(couponInput.trim().toUpperCase())}
                  loading={cartPreview.isPending}
                >
                  Aplicar
                </Button>
              </div>
              {preview?.couponCode && (
                <p className="flex items-center gap-1.5 text-xs text-emerald-300">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span>
                    Cupón <strong>{preview.couponCode}</strong> aplicado
                    {eligibleCouponGameLabel ? ` solo a: ${eligibleCouponGameLabel}` : ''}.
                  </span>
                </p>
              )}
              {preview?.couponError && (
                <p className="text-xs text-red-400">{preview.couponError}</p>
              )}
            </div>
          )}

          {/* Código creador */}
          {config?.features.creatorsEnabled && (
            <Input
              label="Código de creador (opcional)"
              placeholder="Ej: REFILLPRO"
              value={creatorCode}
              onChange={(e) => setCreatorCode(e.target.value.toUpperCase())}
              error={preview?.creatorError ?? undefined}
            />
          )}

          {/* RefillCoins */}
          {user && (
            <WalletMixControl
              walletEnabled={wallet.data?.enabled ?? false}
              walletBalanceUsd={wallet.data?.balanceUsd ?? 0}
              orderTotalUsd={effectiveTotalUsd}
              useWallet={useWalletChecked}
              onUseWalletChange={setUseWalletChecked}
              walletAmountUsd={walletAmountUsd}
              onWalletAmountUsdChange={setWalletAmountUsd}
              amountDueUsd={preview?.amountDueUsd}
            />
          )}

          {/* Método de pago */}
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
              Método de pago
            </p>
            <div className="grid grid-cols-1 gap-2">
              <button
                type="button"
                onClick={() => setPaymentMethod('pagomovil_bdv')}
                className={cn(
                  'rounded-xl border px-3.5 py-2.5 text-left text-sm font-medium transition',
                  paymentMethod === 'pagomovil_bdv'
                    ? 'border-neon-red bg-neon-red/15 text-white'
                    : 'border-base-600 bg-base-900 text-slate-300 hover:border-base-500'
                )}
              >
                Pago Móvil BDV
              </button>
              {config?.transfer?.enabled && (
                <button
                  type="button"
                  onClick={() => setPaymentMethod('transfer')}
                  className={cn(
                    'rounded-xl border px-3.5 py-2.5 text-left text-sm font-medium transition',
                    paymentMethod === 'transfer'
                      ? 'border-neon-red bg-neon-red/15 text-white'
                      : 'border-base-600 bg-base-900 text-slate-300 hover:border-base-500'
                  )}
                >
                  Transferencia bancaria
                </button>
              )}
              {config?.binancePay?.enabled && (
                <button
                  type="button"
                  onClick={() => setPaymentMethod('binance_pay')}
                  className={cn(
                    'rounded-xl border px-3.5 py-2.5 text-left text-sm font-medium transition',
                    paymentMethod === 'binance_pay'
                      ? 'border-neon-red bg-neon-red/15 text-white'
                      : 'border-base-600 bg-base-900 text-slate-300 hover:border-base-500'
                  )}
                >
                  Binance Pay (USDT)
                </button>
              )}
            </div>
          </div>

          <Input
            label="Nota opcional"
            placeholder="Algún comentario para tu orden"
            value={customerNote}
            onChange={(e) => setCustomerNote(e.target.value)}
            maxLength={300}
          />

          {/* Totales */}
          <dl className="space-y-1.5 border-t border-base-600 pt-3 text-sm">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-400">Subtotal</dt>
              <dd className="tabular text-white">{formatUsd(preview?.subtotalUsd ?? cart.subtotalUsd)}</dd>
            </div>
            {(preview?.discountUsd ?? 0) > 0 && (
              <div className="flex justify-between gap-2">
                <dt className="text-emerald-400">Descuento</dt>
                <dd className="tabular font-semibold text-emerald-400">
                  −{formatUsd(preview!.discountUsd)}
                </dd>
              </div>
            )}
            {preview && preview.tierPercent > 0 && (
              <p className="flex items-center gap-1 text-xs text-emerald-300">
                <Sparkles className="h-3.5 w-3.5" aria-hidden />
                Nivel {preview.tier}: −{preview.tierPercent}% aplicado.
              </p>
            )}
            {(preview?.walletAppliedUsd ?? 0) > 0 && (
              <div className="flex justify-between gap-2">
                <dt className="text-amber-300">RefillCoins</dt>
                <dd className="tabular font-semibold text-amber-300">
                  −{formatUsd(preview!.walletAppliedUsd)}
                </dd>
              </div>
            )}
            <div className="flex items-baseline justify-between gap-2 border-t border-base-600 pt-2">
              <dt className="font-semibold text-white">Total a pagar</dt>
              <dd className="text-right">
                <span className="block text-xl font-extrabold tabular text-white">
                  {effectiveDueUsd <= 0
                    ? 'Pagada con saldo'
                    : paymentMethod === 'binance_pay'
                      ? `${formatUsd(effectiveDueUsd)} USDT`
                      : formatBs(effectiveBs)}
                </span>
                <span className="text-xs tabular text-slate-400">
                  {formatUsd(effectiveDueUsd)}
                  {cartPreview.isPending && (
                    <Loader2 className="ml-1 inline h-3 w-3 animate-spin" aria-hidden />
                  )}
                </span>
              </dd>
            </div>
          </dl>

          <Button
            type="button"
            variant="primary"
            size="lg"
            fullWidth
            loading={createCartOrder.isPending}
            disabled={Boolean(user && invalidGameEntry)}
            onClick={handleSubmitOrder}
          >
            {user ? 'Confirmar y pagar' : 'Iniciar sesión para pagar'}
          </Button>

          {user && invalidGameEntry && (
            <p className="text-center text-xs text-amber-400">{invalidGameEntry}</p>
          )}

          <p className="rounded-xl border border-base-600 bg-base-900/60 px-3 py-2.5 text-[11px] leading-relaxed text-slate-400">
            ¿Recargas a varios IDs del mismo juego? Paga el total en un solo Pago Móvil y el vuelto
            queda en tus RefillCoins para la siguiente cuenta.
          </p>
        </aside>
      </div>

      <OpenOrdersDialog
        open={openOrdersVisible}
        onClose={() => setOpenOrdersVisible(false)}
        onAllClosed={() => {
          setOpenOrdersVisible(false);
          handleSubmitOrder();
        }}
      />
    </div>
  );
}
