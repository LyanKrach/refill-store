import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import toast from 'react-hot-toast';
import { useProduct } from '@/hooks/useCatalog';
import {
  useCancelOrder,
  useCreateOrder,
  useLiveOrder,
  useOrder,
  useVerifyPayment,
  useSetPaymentMethod,
  usePayWithWallet,
} from '@/hooks/useOrders';
import { useWallet } from '@/hooks/useAccount';
import { useDocumentTitle } from '@/hooks/useMisc';
import { useAuth } from '@/providers/AuthProvider';
import { useConfig } from '@/providers/ConfigProvider';
import { CheckoutStepper, type CheckoutStep } from '@/features/checkout/CheckoutStepper';
import { PlayerIdStep } from '@/features/checkout/PlayerIdStep';
import { PaymentStep } from '@/features/checkout/PaymentStep';
import { ResultStep } from '@/features/checkout/ResultStep';
import { OpenOrdersDialog } from '@/features/checkout/OpenOrdersDialog';
import {
  OrderProcessingOverlay,
  scrollPageToTop,
  useOrderProcessingHold,
} from '@/features/checkout/OrderProcessingOverlay';
import { FullPageLoader, ErrorState } from '@/components/ui/Feedback';
import { ButtonLink } from '@/components/ui/Button';
import { useRechargeTour } from '@/features/tour/useRechargeTour';
import { ROUTES } from '@/lib/constants';
import { readCreatorCode } from '@/lib/creatorCode';
import { ApiError, isGatewayTimeout } from '@/lib/api';
import { errorMessage } from '@/lib/utils';
import type { CreateOrderResponse, ManualWhatsappHandoff, Order } from '@/types/models';

/** Datos que envía la pantalla de compra al pulsar «Continuar». */
interface CheckoutState {
  playerFields?: Record<string, string>;
  /** Formato anterior: un ID suelto. */
  playerId?: string;
  quantity?: number;
  couponCode?: string | null;
  creatorCode?: string | null;
  playerIdVerified?: boolean;
  playerNickname?: string | null;
  useWallet?: boolean;
  walletAmountUsd?: number;
}

/** Mismo criterio que valida el backend, para avisar antes de enviar. */
const PHONE_PATTERN = /^[\d+\s()-]{7,20}$/;

export function CheckoutPage() {
  const { productId } = useParams<{ productId: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { user, me, isStaff, signInWithGoogle } = useAuth();
  const { config, effectiveMaintenanceMode } = useConfig();
  const { notify: notifyTour } = useRechargeTour();

  const incoming = (location.state as CheckoutState | null) ?? null;

  /**
   * Orden que se está retomando.
   *
   * Antes «Completar el pago» abría un checkout vacío y volvía a pedir el ID,
   * con el reloj de la orden ya corriendo. Ahora se carga la orden existente y
   * se cae directo en la pantalla de pago, con su cuenta atrás original.
   */
  const resumeOrderId = searchParams.get('orden');
  const resumed = useOrder(resumeOrderId ?? undefined);

  const { product, game, isLoading, notFound } = useProduct(productId);

  const [step, setStep] = useState<CheckoutStep>(resumeOrderId ? 'payment' : 'player');
  const [playerValues, setPlayerValues] = useState<Record<string, string>>(
    incoming?.playerFields ?? (incoming?.playerId ? { playerId: incoming.playerId } : {})
  );
  const [quantity] = useState(incoming?.quantity ?? 1);
  const [couponCode, setCouponCode] = useState(incoming?.couponCode ?? '');
  const [orderData, setOrderData] = useState<CreateOrderResponse | null>(null);
  const [finalOrder, setFinalOrder] = useState<Order | null>(null);
  const [manualHandoff, setManualHandoff] = useState<ManualWhatsappHandoff | null>(null);
  const [lastReference, setLastReference] = useState<string | null>(null);
  const [autoRedirectWa, setAutoRedirectWa] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [timeoutPendingAt, setTimeoutPendingAt] = useState<number | null>(null);
  const [attempts, setAttempts] = useState(0);
  const [openOrdersVisible, setOpenOrdersVisible] = useState(false);
  // Sólo lo piden los productos manuales configurados así. Se precarga del
  // perfil para que quien ya lo dejó una vez no lo escriba otra.
  const [contactPhone, setContactPhone] = useState('');
  const [playerNickname, setPlayerNickname] = useState<string | null>(incoming?.playerNickname ?? null);
  const [useWalletChecked, setUseWalletChecked] = useState(incoming?.useWallet ?? false);
  const [walletAmountUsd, setWalletAmountUsd] = useState<number | undefined>(incoming?.walletAmountUsd);

  const createOrder = useCreateOrder();
  const verifyPayment = useVerifyPayment(orderData?.order.id);
  const setPaymentMethod = useSetPaymentMethod(orderData?.order.id);
  const cancelOrder = useCancelOrder();
  const payWithWallet = usePayWithWallet(orderData?.order.id);
  const wallet = useWallet();
  const { holdStatus, holdMethod, finishWithHold, clearHold } = useOrderProcessingHold();

  // Mientras el proveedor despacha, el estado cambia solo: se escucha en vivo.
  const liveOrder = useLiveOrder(finalOrder?.id, finalOrder ?? undefined);

  useDocumentTitle(product ? `Comprar ${product.name}` : 'Comprar');

  // Este producto lo entrega el equipo y necesita poder escribirle al cliente.
  const needsPhone = product?.fulfillment === 'manual' && product.manualFlow === 'phone';

  const maxAttempts = config?.checkout.maxVerifyAttempts ?? 5;

  const hasPlayerData = useMemo(
    () => Object.values(playerValues).some((value) => value.trim().length > 0),
    [playerValues]
  );
  const requiresPlayerData =
    game?.requiresPlayerData !== false &&
    (product && typeof product.requiresDeliveryEmail === 'boolean'
      ? product.requiresDeliveryEmail
      : game?.providerFamily === 'ia'
        ? false
        : true);

  /**
   * La orden retomada se resuelve una sola vez.
   *
   * El `ref` importa: tras verificar el pago, la caché de la orden se invalida y
   * `resumed` vuelve a traerla, ya como `completed`. Sin esta guarda el efecto
   * se dispararía otra vez y sacaría al cliente de la pantalla de «recarga
   * entregada» justo cuando la está leyendo.
   */
  useEffect(() => {
    if (me?.profile.phone) setContactPhone((current) => current || me.profile.phone!);
  }, [me]);

  const resumeHandled = useRef(false);

  useEffect(() => {
    if (resumeHandled.current) return;
    if (!resumeOrderId || !resumed.data?.payment) return;

    resumeHandled.current = true;
    const order = resumed.data.order;

    if (!['awaiting_payment', 'payment_rejected'].includes(order.status)) {
      // Ya no se puede pagar (se completó, se canceló o caducó): mejor llevarlo
      // al detalle que dejarlo mirando un formulario inútil.
      navigate(ROUTES.order(order.id), { replace: true });
      return;
    }

    setOrderData({ order, payment: resumed.data.payment });
    setAttempts(order.payment.attempts ?? 0);
    setStep('payment');
  }, [resumeOrderId, resumed.data, navigate]);

  const handleCreateOrder = (verifiedNickname?: string | null) => {
    if (!game || !product) return;

    if (needsPhone && !PHONE_PATTERN.test(contactPhone.trim())) {
      toast.error('Necesitamos tu número de WhatsApp para entregarte este producto.');
      document.getElementById('contacto-telefono')?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
      return;
    }

    const nicknameToUse = verifiedNickname ?? playerNickname ?? null;

    createOrder.mutate(
      {
        gameId: game.id,
        productId: product.id,
        playerFields: playerValues,
        playerNickname: nicknameToUse,
        quantity,
        couponCode: couponCode.trim() || null,
        // El código del creador viaja desde el enlace, no lo escribe el cliente.
        creatorCode: readCreatorCode() || null,
        contactPhone: needsPhone ? contactPhone.trim() : null,
        deliveryEmail:
          requiresPlayerData
            ? ((playerValues.deliveryEmail ?? playerValues.targetEmail ?? '').trim() || null)
            : null,
        useWallet: useWalletChecked,
        ...(useWalletChecked && walletAmountUsd !== undefined ? { walletAmountUsd } : {}),
      },
      {
        onSuccess: (data) => {
          setOrderData(data);
          setAttempts(0);
          setVerifyError(null);

          /**
           * Se sustituye la entrada del historial por la de «retomar esta
           * orden», sin los datos del jugador.
           *
           * Sin esto se creaba una orden por cada vuelta atrás. `location.state`
           * queda pegado a la entrada del historial, así que al volver con el
           * botón del teléfono el checkout se montaba de nuevo, veía los datos
           * ahí y creaba OTRA orden: quedaban esperando pago hasta caducar. Ya
           * había 6 así, de 5 clientes distintos.
           *
           * Con `?orden=` en la URL, volver a esa entrada retoma la que ya
           * existe —o lleva al detalle si ya se pagó— en vez de crear nada.
           */
          resumeHandled.current = true;
          navigate(`${ROUTES.checkout(product.id)}?orden=${data.order.id}`, {
            replace: true,
            state: null,
          });

          // Pagada íntegra con saldo: no hay nada que transferir, se salta el
          // paso de pago y se muestra el resultado.
          if (data.payment.amountBs <= 0 || data.payment.amountUsd <= 0) {
            setFinalOrder(data.order);
            setStep('result');
            toast.success('Pagada con tus RefillCoins.');
            return;
          }

          setStep('payment');
        },
        onError: (error) => {
          // El tope de órdenes abiertas tiene salida propia: se ofrece
          // cancelarlas o pagarlas ahí mismo en vez de dejar un toast opaco.
          if (
            error instanceof ApiError &&
            (error.details as { code?: string } | undefined)?.code === 'too_many_open_orders'
          ) {
            setOpenOrdersVisible(true);
          } else {
            toast.error(errorMessage(error));
          }
          setStep('player');
        },
      }
    );
  };

  /**
   * Cuando se llega desde la pantalla de compra ya está todo elegido, así que
   * la orden se crea sola y el cliente aterriza directo en el pago. El `ref`
   * evita que se dispare dos veces (StrictMode monta los efectos dos veces en
   * desarrollo, y sin guarda se crearían dos órdenes).
   */
  const autoCreated = useRef(false);

  useEffect(() => {
    if (autoCreated.current || resumeOrderId) return;
    if ((requiresPlayerData && !hasPlayerData) || !user || !product || !game) return;
    if (!game.active || !product.active || (product.stock !== null && product.stock <= 0)) return;
    if (step !== 'player' || orderData || createOrder.isPending) return;

    autoCreated.current = true;
    handleCreateOrder();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasPlayerData, requiresPlayerData, user, product, game, step, orderData, resumeOrderId]);

  // Pasar a «resultado» (referencia verificada, saldo, etc.) hace avanzar la guía.
  useEffect(() => {
    if (step === 'result') notifyTour('payment-submitted');
  }, [step, notifyTour]);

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

  // El cargador sólo cuando aún no hay nada que mostrar. Tras crear la orden la
  // URL pasa a llevar `?orden=`, lo que dispara su consulta; sin el
  // `!orderData` esa consulta taparía con un cargador la pantalla de pago que
  // el cliente ya tiene delante.
  if (isLoading || (resumeOrderId && resumed.isLoading && !orderData)) {
    return <FullPageLoader label="Cargando tu orden…" />;
  }

  const productUnavailable =
    notFound ||
    !product ||
    !game ||
    !game.active ||
    !product.active ||
    (product.stock !== null && product.stock <= 0);

  if (productUnavailable) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16">
        <ErrorState
          title="Producto no disponible"
          message="Este paquete ya no existe, se agotó o fue desactivado."
          action={
            <ButtonLink to={game && game.active ? ROUTES.game(game.id) : ROUTES.home} variant="secondary">
              Ver catálogo
            </ButtonLink>
          }
        />
      </div>
    );
  }

  if (effectiveMaintenanceMode && !isStaff) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16">
        <ErrorState
          title="Estamos en mantenimiento"
          message={config?.features.maintenanceMessage || 'Volvemos en unos minutos.'}
          action={
            <ButtonLink to={ROUTES.home} variant="secondary">
              Volver al inicio
            </ButtonLink>
          }
        />
      </div>
    );
  }

  const handleVerify = (reference: string) => {
    setVerifyError(null);
    setLastReference(reference);

    verifyPayment.mutate(reference, {
      onSuccess: (result) => {
        finishWithHold(result.order.status, () => {
          setFinalOrder(result.order);
          setManualHandoff(result.handoff ?? null);
          setAutoRedirectWa(result.order.fulfillment === 'manual');
          setStep('result');

          if (result.order.status === 'completed') {
            toast.success('¡Recarga entregada!');
          } else if (result.order.status === 'awaiting_manual') {
            toast.success('Pago verificado. Redirigiendo a WhatsApp…');
          }
        });
      },
      onError: (error) => {
        clearHold();
        // El proxy corta a los 26 s pero el servidor sigue verificando y
        // despachando hasta 120 s. Ese corte no es un fallo: la orden casi
        // siempre termina bien. Se pasa a la pantalla de resultado, que escucha
        // la orden en vivo y va a mostrar la entrega en cuanto ocurra.
        if (isGatewayTimeout(error) && orderData) {
          setFinalOrder({ ...orderData.order, status: 'verifying' });
          setAutoRedirectWa(orderData.order.fulfillment === 'manual');
          setStep('result');
          toast('Tu pago está en proceso. Te avisamos aquí mismo en unos segundos.', {
            icon: '⏳',
          });
          return;
        }

        setAttempts((current) => current + 1);
        const message = errorMessage(error);
        setVerifyError(message);

        // Cada referencia nueva reinicia el plazo en el servidor. Sin esto el
        // contador de la pantalla seguiría corriendo hacia el vencimiento
        // viejo y el cliente creería que le quedan dos minutos cuando tiene
        // quince para ir al banco a completar el pago.
        const detalles = (error as ApiError)?.details ?? {};
        const nuevoVencimiento = detalles.expiresAt;
        const pagado = detalles.paidBs;
        const pendiente = detalles.pendingBs;

        if (orderData && (typeof nuevoVencimiento === 'number' || typeof pagado === 'number')) {
          setOrderData({
            ...orderData,
            payment: {
              ...orderData.payment,
              ...(typeof nuevoVencimiento === 'number' ? { expiresAt: nuevoVencimiento } : {}),
              // Tras un pago parcial la pantalla debe pedir sólo la diferencia.
              ...(typeof pagado === 'number' ? { paidBs: pagado } : {}),
              ...(typeof pendiente === 'number' ? { amountBs: pendiente } : {}),
            },
          });
        }

        // Si el proveedor está caído no es culpa del cliente: se le dice que
        // reintente en vez de dar el pago por perdido.
        if (error instanceof ApiError && error.code === 'provider_error') {
          setTimeoutPendingAt(Date.now());
          toast.error(
            'El banco está tardando en confirmar tu pago. No canceles esta orden ni crees otra: vuelve a intentarlo en 30–60 segundos.'
          );
        } else {
          toast.error(message);
        }
      },
    });
  };

  const handleCancel = () => {
    if (!orderData) return;

    cancelOrder.mutate(orderData.order.id, {
      onSuccess: () => {
        toast.success('Orden cancelada.');
        navigate(ROUTES.game(game.id));
      },
      onError: (error) => toast.error(errorMessage(error)),
    });
  };

  // Llegó con todo listo pero sin sesión: al iniciarla, el efecto crea la orden.
  const waitingForAutoOrder = hasPlayerData && Boolean(user) && step === 'player' && !orderData;

  return (
    <div className="mx-auto max-w-lg px-4 pb-10 pt-4">
      <div className="mb-4 flex items-center justify-between gap-3">
        <Link
          to={`${ROUTES.game(game.id)}?pkg=${product.id}`}
          className="inline-flex items-center gap-1 text-sm text-slate-400 transition hover:text-white"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          {game.name}
        </Link>
      </div>

      <div className="mb-6">
        <CheckoutStepper current={step} />
      </div>

      {step === 'player' &&
        (waitingForAutoOrder || createOrder.isPending ? (
          <FullPageLoader label="Preparando tu orden…" />
        ) : (
          <PlayerIdStep
            game={game}
            product={product}
            values={playerValues}
            onValuesChange={setPlayerValues}
            couponCode={couponCode}
            onCouponChange={setCouponCode}
            couponsEnabled={config?.features.couponsEnabled ?? false}
            needsPhone={needsPhone}
            contactPhone={contactPhone}
            onContactPhoneChange={setContactPhone}
            onContinue={(nickname) => {
              if (nickname) setPlayerNickname(nickname);
              handleCreateOrder(nickname);
            }}
            submitting={createOrder.isPending}
            requiresLogin={!user}
            onLogin={() => {
              void signInWithGoogle().catch((error) => toast.error(errorMessage(error)));
            }}
            walletEnabled={wallet.data?.enabled ?? false}
            walletBalanceUsd={wallet.data?.balanceUsd ?? 0}
            useWallet={useWalletChecked}
            onUseWalletChange={setUseWalletChecked}
            walletAmountUsd={walletAmountUsd}
            onWalletAmountUsdChange={setWalletAmountUsd}
          />
        ))}

      {step === 'payment' && orderData && (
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
                finishWithHold(
                  result.order.status,
                  () => {
                    setFinalOrder(result.order);
                    setStep('result');
                    toast.success('¡Pagado con RefillCoins!');
                  },
                  'wallet'
                );
              },
              onError: (error) => {
                clearHold();
                toast.error(errorMessage(error));
              },
            })
          }
          switchingMethod={setPaymentMethod.isPending}
          onMethodChange={(method) =>
            setPaymentMethod.mutate(method, {
              // La respuesta trae ya las instrucciones del método nuevo: se
              // reemplaza la orden en pantalla y los datos cambian al vuelo.
              onSuccess: (data) => setOrderData(data),
              onError: (error) => toast.error(errorMessage(error)),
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
      )}

      {step === 'result' && (liveOrder ?? finalOrder) && (
        <ResultStep
          order={(liveOrder ?? finalOrder)!}
          game={game}
          supportUrl={config?.supportUrl}
          handoff={manualHandoff}
          referenceHint={lastReference}
          autoRedirectWhatsapp={autoRedirectWa}
        />
      )}

      <OpenOrdersDialog
        open={openOrdersVisible}
        onClose={() => setOpenOrdersVisible(false)}
        onAllClosed={() => {
          setOpenOrdersVisible(false);
          autoCreated.current = false;
          handleCreateOrder();
        }}
      />

      <OrderProcessingOverlay
        open={verifyPayment.isPending || payWithWallet.isPending || Boolean(holdStatus)}
        order={orderData?.order}
        payment={orderData?.payment}
        methodOverride={payWithWallet.isPending ? 'wallet' : holdMethod}
        statusOverride={holdStatus}
      />
    </div>
  );
}
