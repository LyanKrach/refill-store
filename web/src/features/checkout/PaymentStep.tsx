import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Clock, Coins, Landmark, Receipt, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { CopyField } from '@/components/common/CopyField';
import { PaymentProofUploader } from '@/features/checkout/PaymentProofUploader';
import { useCountdown } from '@/hooks/useMisc';
import { ROUTES } from '@/lib/constants';
import { formatBs, formatUsd, formatRefillCoins } from '@/lib/format';
import { onlyDigits, cn } from '@/lib/utils';
import type { CreateOrderResponse, PaymentProofExtraction } from '@/types/models';

const TIMEOUT_WARNING_WINDOW_MS = 10 * 60_000;

function toMillisLike(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  if (typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if (typeof v.toMillis === 'function') {
      const ms = (v.toMillis as () => number)();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof v._seconds === 'number') return v._seconds * 1000 + Math.floor(Number(v._nanoseconds ?? 0) / 1e6);
    if (typeof v.seconds === 'number') return v.seconds * 1000 + Math.floor(Number(v.nanoseconds ?? 0) / 1e6);
  }
  return null;
}

interface PaymentStepProps {
  data: CreateOrderResponse;
  /** La transferencia sólo se ofrece si el panel la tiene activa y con cuenta. */
  transferEnabled: boolean;
  binancePayEnabled: boolean;
  /** RefillCoins: pagar con el saldo interno. */
  walletEnabled: boolean;
  walletBalanceUsd: number;
  onPayWithWallet: () => void;
  payingWithWallet: boolean;
  onMethodChange: (method: 'pagomovil_bdv' | 'transfer' | 'binance_pay') => void;
  switchingMethod: boolean;
  onVerify: (reference: string) => void;
  verifying: boolean;
  error: string | null;
  onCancel: () => void;
  cancelling: boolean;
  attemptsLeft: number;
  /** Epoch ms de un timeout transitorio reciente en /verify (complementa el campo de la orden). */
  timeoutPendingAt?: number | null;
}

/**
 * Pantalla de pago.
 *
 * El orden de la información sigue lo que el cliente necesita hacer, en ese
 * mismo orden: cuánto pagar, a dónde, y dónde pegar la referencia. El monto va
 * primero y destacado porque un bolívar de diferencia hace que la verificación
 * contra el banco falle.
 */
export function PaymentStep({
  data,
  transferEnabled,
  binancePayEnabled,
  walletEnabled,
  walletBalanceUsd,
  onPayWithWallet,
  payingWithWallet,
  onMethodChange,
  switchingMethod,
  onVerify,
  verifying,
  error,
  onCancel,
  cancelling,
  attemptsLeft,
  timeoutPendingAt,
}: PaymentStepProps) {
  const [reference, setReference] = useState('');
  const [detectedAmount, setDetectedAmount] = useState('');
  const [detectedBank, setDetectedBank] = useState('');
  const [hasProofDetails, setHasProofDetails] = useState(false);
  const [touched, setTouched] = useState(false);
  const [useCoins, setUseCoins] = useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const { display: timeLeft, expired } = useCountdown(data.payment.expiresAt);

  const pendingAtMs =
    (typeof timeoutPendingAt === 'number' && Number.isFinite(timeoutPendingAt)
      ? timeoutPendingAt
      : null) ?? toMillisLike(data.order.payment?.timeoutPendingAt);
  const isTimeoutPendingRecent =
    pendingAtMs !== null &&
    nowMs - pendingAtMs >= -5_000 &&
    nowMs - pendingAtMs < TIMEOUT_WARNING_WINDOW_MS;

  const {
    method,
    bank,
    amountBs,
    paidBs,
    totalBs,
    amountUsd,
    totalUsd,
    walletAppliedUsd,
    referenceMinLength,
    referenceMaxLength,
  } = data.payment;

  const isTransfer = method === 'transfer';
  const isBinancePay = method === 'binance_pay';
  const supportsProofUpload = !isBinancePay;

  useEffect(() => {
    setReference('');
    setDetectedAmount('');
    setDetectedBank('');
    setHasProofDetails(false);
    setTouched(false);
    setConfirmCancelOpen(false);
  }, [data.order.id]);

  useEffect(() => {
    if (pendingAtMs === null) return;
    const remaining = pendingAtMs + TIMEOUT_WARNING_WINDOW_MS - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setNowMs(Date.now()), remaining + 50);
    return () => window.clearTimeout(timer);
  }, [pendingAtMs]);

  useEffect(() => {
    if (timeoutPendingAt) setNowMs(Date.now());
  }, [timeoutPendingAt]);

  useEffect(() => {
    if (isBinancePay) {
      setDetectedAmount('');
      setDetectedBank('');
      setHasProofDetails(false);
    }
  }, [isBinancePay]);

  const parsedDetectedAmount = Number.parseFloat(detectedAmount);
  const amountMismatch =
    supportsProofUpload &&
    hasProofDetails &&
    Number.isFinite(parsedDetectedAmount) &&
    parsedDetectedAmount > 0 &&
    Math.abs(parsedDetectedAmount - amountBs) > 0.5;

  const handleProofExtracted = (result: PaymentProofExtraction) => {
    const cleanRef = onlyDigits(result.reference).slice(0, referenceMaxLength);
    if (result.success && cleanRef) {
      setReference(cleanRef);
      setTouched(true);
    }
    setDetectedAmount(result.amount);
    setDetectedBank(result.bank);
    setHasProofDetails(Boolean(result.amount || result.bank));
  };

  const handleProofClear = () => {
    setDetectedAmount('');
    setDetectedBank('');
    setHasProofDetails(false);
  };
  // Ya abonó algo y falta la diferencia: hay que decírselo con todas las
  // letras, o va a transferir el total otra vez.
  const hayParcial = (paidBs ?? 0) > 0;
  const isMixedWallet = walletAppliedUsd > 0 && amountUsd > 0;
  // Si ya se aplicaron RefillCoins o hay abono bancario parcial, el saldo
  // restante se paga con Pago Móvil, Transferencia o Binance Pay.
  const showWallet = walletEnabled && !hayParcial && walletAppliedUsd <= 0;
  const showMethodPicker = transferEnabled || binancePayEnabled || showWallet;
  const coinsActive = showWallet && useCoins;
  const coinsMissingUsd = Math.max(0, amountUsd - walletBalanceUsd);
  const hasEnoughCoins = coinsMissingUsd <= 0.0049;

  const isValidReference =
    reference.length >= referenceMinLength && reference.length <= referenceMaxLength;

  return (
    <div className="space-y-5">
      {/* 1. Cuánto pagar */}
      <div className="card ring-gradient text-center">
        <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
          {isMixedWallet ? 'Restante a pagar ahora' : 'Monto exacto a pagar'}
        </p>
        <p className="mt-2 text-4xl font-extrabold tabular text-white">
          {coinsActive || isBinancePay ? `${formatUsd(amountUsd)}${isBinancePay ? ' USDT' : ''}` : formatBs(amountBs)}
        </p>
        <p className="mt-1 text-sm tabular text-slate-400">
          {coinsActive
            ? 'Se descuenta de tus RefillCoins'
            : isBinancePay
              ? 'Importe en Tether (USDT)'
              : `${formatUsd(amountUsd)} · Tasa ${formatBs(data.payment.rate)}`}
        </p>

        {isMixedWallet ? (
          <div className="mx-auto mt-4 max-w-sm rounded-xl border border-amber-500/25 bg-amber-500/5 p-3 text-left text-xs">
            <dl className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-400">Total de la orden</dt>
                <dd className="tabular font-medium text-slate-200">
                  {formatUsd(data.order.pricing.totalUsd)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="flex items-center gap-1 text-amber-300">
                  <Coins className="h-3.5 w-3.5" aria-hidden />
                  RefillCoins aplicadas
                </dt>
                <dd className="tabular font-semibold text-amber-300">
                  −{formatRefillCoins(walletAppliedUsd)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-amber-500/20 pt-1.5">
                <dt className="font-semibold text-white">Restante a pagar ahora</dt>
                <dd className="tabular font-bold text-white">
                  {formatUsd(amountUsd)} · {isBinancePay ? `${formatUsd(amountUsd)} USDT` : formatBs(amountBs)}
                </dd>
              </div>
            </dl>
            <p className="mt-2 text-[11px] leading-relaxed text-amber-100/80">
              Si la orden expira o la cancelas antes de pagar el restante, tus RefillCoins
              reservadas regresan automáticamente a tu billetera.
            </p>
          </div>
        ) : walletAppliedUsd > 0 && (
          <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-300">
            <Coins className="h-3.5 w-3.5" aria-hidden />
            Ya se descontaron {formatRefillCoins(walletAppliedUsd)} de tus RefillCoins
          </p>
        )}

        <div className="mt-4 flex items-center justify-center gap-2 text-sm">
          {expired ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-red-500/15 px-3 py-1 font-semibold text-red-300">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
              Orden expirada
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-3 py-1 font-semibold text-amber-300">
              <Clock className="h-3.5 w-3.5" aria-hidden />
              Tiempo para pagar: <span className="tabular">{timeLeft}</span>
            </span>
          )}
        </div>

        {hayParcial ? (
          <div className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100">
            <p>
              Ya recibimos <strong>{isBinancePay ? `${formatUsd(Math.max(0, totalUsd - amountUsd))} USDT` : formatBs(paidBs)}</strong> de los{' '}
              <strong>{isBinancePay ? `${formatUsd(totalUsd)} USDT` : formatBs(totalBs)}</strong> de esta orden.
            </p>
            <p className="mt-1">
              Paga sólo los <strong>{isBinancePay ? `${formatUsd(amountUsd)} USDT` : formatBs(amountBs)}</strong> que faltan y pega la
              referencia nueva aquí mismo. No hace falta crear otra orden.
            </p>
          </div>
        ) : (
          <p className="mt-3 text-xs text-slate-500">
            Si transfieres de menos, guardamos ese pago y te pedimos sólo la diferencia. De más,
            te lo abonamos a tus RefillCoins (1 USD = 1 RC).
          </p>
        )}
      </div>

      {/* 2. Cómo pagar. Va aquí, pegado a los datos, y no en el paso anterior:
          es donde el cliente los mira y donde cambia de idea. */}
      {showMethodPicker && (
        <div className="card">
          <p className="text-sm font-semibold text-white">¿Cómo vas a pagar?</p>
          <p className="mt-0.5 text-xs text-slate-400">
            Elige dónde pagar; sólo mostraremos los datos de esa opción.
          </p>

          <div className={`mt-3 grid gap-2 ${[transferEnabled, binancePayEnabled, showWallet].filter(Boolean).length >= 2 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-2'}`}>
            {(
              [
                { id: 'pagomovil_bdv', label: 'Pago Móvil', hint: 'Al teléfono' },
                { id: 'transfer', label: 'Transferencia', hint: 'A la cuenta' },
                ...(binancePayEnabled ? [{ id: 'binance_pay' as const, label: 'Binance Pay', hint: 'A tu Binance' }] : []),
              ] as const
            ).map((option) => (
              <button
                key={option.id}
                type="button"
                disabled={switchingMethod || (!coinsActive && method === option.id) || hayParcial}
                onClick={() => {
                  setUseCoins(false);
                  if (method !== option.id) onMethodChange(option.id);
                }}
                aria-pressed={!coinsActive && method === option.id}
                className={cn(
                  'rounded-xl border px-3 py-2.5 text-left transition disabled:cursor-default',
                  !coinsActive && method === option.id
                    ? 'border-neon-red bg-neon-red/10'
                    : 'border-base-600 bg-base-900 hover:border-base-500',
                  switchingMethod && 'opacity-60'
                )}
              >
                <span className="block text-sm font-semibold text-white">{option.label}</span>
                <span className="block text-xs text-slate-400">{option.hint}</span>
              </button>
            ))}
            {showWallet && (
              <button
                type="button"
                onClick={() => setUseCoins(true)}
                aria-pressed={coinsActive}
                className={cn(
                  'rounded-xl border px-3 py-2.5 text-left transition',
                  coinsActive
                    ? 'border-emerald-400 bg-emerald-500/10'
                    : 'border-base-600 bg-base-900 hover:border-base-500'
                )}
              >
                <span className="flex items-center gap-1 text-sm font-semibold text-white">
                  <Coins className="h-3.5 w-3.5 text-amber-400" aria-hidden />
                  RefillCoins
                </span>
                <span className="block text-xs text-slate-400">{formatRefillCoins(walletBalanceUsd)}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* RefillCoins: pago inmediato con RefillCoins, sin referencia ni banco. */}
      {coinsActive && (
        <div className="card border-amber-500/30 bg-amber-500/5">
          <div className="mb-3 flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400">
              <Coins className="h-4 w-4" aria-hidden />
            </span>
            <div>
              <h3 className="text-sm font-semibold text-white">Pagar con RefillCoins</h3>
              <p className="text-xs text-slate-400">Se descuenta de tus RefillCoins y se entrega al instante (1 USD = 1 RC).</p>
            </div>
          </div>

          <dl className="space-y-2 text-sm">
            <div className="flex items-center justify-between">
              <dt className="text-slate-400">Tus RefillCoins</dt>
              <dd className="tabular text-slate-200">{formatRefillCoins(walletBalanceUsd)}</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-slate-400">Total de la orden</dt>
              <dd className="tabular text-slate-200">−{formatRefillCoins(amountUsd)}</dd>
            </div>
            <div className="flex items-center justify-between border-t border-base-600 pt-2">
              <dt className="font-semibold text-white">RefillCoins restantes</dt>
              <dd className="tabular font-semibold text-amber-300">
                {formatRefillCoins(Math.max(0, walletBalanceUsd - amountUsd))}
              </dd>
            </div>
          </dl>

          {hasEnoughCoins ? (
            <>
              <Button
                className="mt-4"
                size="lg"
                fullWidth
                loading={payingWithWallet}
                disabled={expired}
                onClick={onPayWithWallet}
                leftIcon={!payingWithWallet ? <Coins className="h-4 w-4 text-amber-400" aria-hidden /> : undefined}
              >
                {payingWithWallet ? 'Procesando pago…' : `Pagar ${formatRefillCoins(amountUsd)} con RefillCoins`}
              </Button>
              <p className="mt-2.5 text-center text-xs leading-relaxed text-[var(--text-muted)]">
                Al confirmar tu pago aceptas los{' '}
                <Link
                  to={ROUTES.terms}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold text-neon-crimson underline underline-offset-2"
                >
                  Términos y condiciones
                </Link>
                , incluida la política de no reembolso tras el despacho y la responsabilidad sobre el
                ID, servidor y región del jugador.
              </p>
            </>
          ) : (
            <div className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100">
              <p>
                Te faltan <strong>{formatRefillCoins(coinsMissingUsd)}</strong> para cubrir esta orden.
                Recarga RefillCoins o paga con otro método.
              </p>
              <Link
                to={ROUTES.wallet}
                className="mt-2 inline-block font-semibold text-amber-300 hover:underline"
              >
                Recargar RefillCoins →
              </Link>
            </div>
          )}
        </div>
      )}

      {!coinsActive && (<>
      {/* 3. A dónde pagar */}
      <div className="card" data-tour="payment-bank-details">
        <div className="mb-3 flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-neon-red/15 text-neon-red">
            <Landmark className="h-4 w-4" aria-hidden />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-white">
              {isTransfer ? 'Datos para la transferencia' : isBinancePay ? 'Pagar con Binance Pay' : 'Datos del Pago Móvil'}
            </h3>
            <p className="text-xs text-slate-400">Toca cualquier dato para copiarlo</p>
          </div>
        </div>

        <div className="space-y-2">
          {isBinancePay ? (
            <CopyField label="Binance Pay ID" value={bank.binancePayId ?? ''} display={bank.binancePayId ?? ''} emphasis />
          ) : <>
          <CopyField label="Banco" value={bank.code} display={`${bank.code} · ${bank.name}`} />
          <CopyField
            label={isTransfer ? 'Cédula / RIF' : 'Cédula'}
            value={bank.idNumber.replace(/[^\dVEJGvejg-]/g, '')}
            display={bank.idNumber}
          />
          {/* Un Pago Móvil se hace al teléfono y una transferencia al número de
              cuenta: mostrar los dos confunde y aumenta el riesgo de que el
              cliente pague al dato equivocado. */}
          {isTransfer ? (
            <CopyField
              label={`Cuenta ${bank.accountType === 'ahorro' ? 'de ahorro' : 'corriente'}`}
              value={onlyDigits(bank.accountNumber ?? '')}
              display={bank.accountNumber ?? ''}
            />
          ) : (
            <CopyField label="Teléfono" value={onlyDigits(bank.phone)} display={bank.phone} />
          )}
          </>}
          {isBinancePay ? (
            <CopyField label="Monto a enviar" value={amountUsd.toFixed(2)} display={`${formatUsd(amountUsd)} USDT`} emphasis />
          ) : (
            <CopyField label="Monto" value={amountBs.toFixed(2)} display={formatBs(amountBs)} emphasis />
          )}
        </div>
      </div>

      {/* 4. Referencia */}
      <div className="card" data-tour="payment-reference-form">
        <div className="mb-3 flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
            <Receipt className="h-4 w-4" aria-hidden />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-white">Confirma tu pago</h3>
            <p className="text-xs text-slate-400">
              {isBinancePay
                ? 'Pega el código o referencia de la operación de Binance Pay'
                : 'Sube la captura para autocompletar o pega la referencia bancaria'}
            </p>
          </div>
        </div>

        {supportsProofUpload && (
          <PaymentProofUploader
            key={data.order.id}
            orderId={data.order.id}
            disabled={expired || verifying}
            onExtracted={handleProofExtracted}
            onClear={handleProofClear}
          />
        )}

        <Input
          label={supportsProofUpload ? 'Número de referencia' : undefined}
          inputMode={isBinancePay ? 'text' : 'numeric'}
          autoComplete="off"
          placeholder={isBinancePay ? 'Código de la operación' : 'Ej: 12345678'}
          value={reference}
          onChange={(event) => setReference((isBinancePay ? event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') : onlyDigits(event.target.value)).slice(0, referenceMaxLength))}
          onBlur={() => setTouched(true)}
          error={
            error ??
            (touched && reference.length > 0 && !isValidReference
              ? isBinancePay
                ? `El código debe tener entre ${referenceMinLength} y ${referenceMaxLength} caracteres.`
                : `La referencia debe tener entre ${referenceMinLength} y ${referenceMaxLength} dígitos.`
              : null)
          }
          hint={isBinancePay ? 'Escribe el código tal como aparece en el comprobante de Binance Pay.' : 'Sólo números. Si tu referencia tiene letras o guiones, escribe únicamente los dígitos.'}
        />

        {supportsProofUpload && hasProofDetails && (
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <Input
              label="Monto detectado (Bs)"
              inputMode="decimal"
              autoComplete="off"
              placeholder="Ej: 125.50"
              value={detectedAmount}
              onChange={(event) => setDetectedAmount(event.target.value)}
            />
            <Input
              label="Banco emisor detectado"
              autoComplete="off"
              placeholder="Ej: Banesco, Mercantil, BDV"
              value={detectedBank}
              onChange={(event) => setDetectedBank(event.target.value)}
            />
          </div>
        )}

        {amountMismatch && (
          <p className="mt-2 flex items-start gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden />
            <span>
              El comprobante indica <strong>{formatBs(parsedDetectedAmount)}</strong> y el monto exacto es{' '}
              <strong>{formatBs(amountBs)}</strong>. Verifica antes de confirmar.
            </span>
          </p>
        )}

        {isTimeoutPendingRecent && (
          <div
            role="status"
            className="mt-3 flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden />
            <p>
              El banco está tardando en confirmar tu pago. No canceles esta orden ni crees otra:
              vuelve a tocar <strong>&apos;Ya pagué, verificar&apos;</strong> en 30–60 segundos.
            </p>
          </div>
        )}

        {attemptsLeft <= 2 && attemptsLeft > 0 && (
          <p className="mt-2 text-xs text-amber-400">
            Te quedan {attemptsLeft} intento{attemptsLeft === 1 ? '' : 's'} de verificación.
          </p>
        )}

        <Button
          className="mt-4"
          size="lg"
          fullWidth
          loading={verifying}
          disabled={!isValidReference || expired}
          onClick={() => {
            setTouched(true);
            if (isValidReference) onVerify(reference);
          }}
          leftIcon={!verifying ? <ShieldCheck className="h-4 w-4" aria-hidden /> : undefined}
        >
          {verifying ? 'Verificando con el banco…' : 'Ya pagué, verificar'}
        </Button>

        <p className="mt-2.5 text-center text-xs leading-relaxed text-[var(--text-muted)]">
          Al confirmar tu pago aceptas los{' '}
          <Link
            to={ROUTES.terms}
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold text-neon-crimson underline underline-offset-2"
          >
            Términos y condiciones
          </Link>
          , incluida la política de no reembolso tras el despacho y la responsabilidad sobre el ID,
          servidor y región del jugador.
        </p>

        <p className="mt-3 text-center text-xs text-slate-500">
          {isBinancePay
            ? 'Verificamos tu pago con Pabilo. No subas capturas ni envíes nada por WhatsApp.'
            : 'Verificamos tu pago directamente con el banco. No envíes capturas por WhatsApp.'}
        </p>
      </div>

      </>)}

      {confirmCancelOpen && isTimeoutPendingRecent ? (
        <div
          role="alertdialog"
          aria-labelledby="cancel-timeout-warning-title"
          className="space-y-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs leading-relaxed text-amber-100"
        >
          <p id="cancel-timeout-warning-title" className="flex items-center gap-1.5 font-semibold text-amber-300">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
            ¿Seguro que quieres cancelar esta orden?
          </p>
          <p>
            Tu pago puede estar confirmándose con el banco en este momento. Si cancelas ahora y
            creaste otra orden, podrías ver un retraso al validar tu referencia. Te recomendamos
            seguir esperando y reintentar en 30–60 segundos.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button
              variant="secondary"
              fullWidth
              disabled={cancelling}
              onClick={() => setConfirmCancelOpen(false)}
            >
              Seguir esperando
            </Button>
            <Button
              variant="ghost"
              fullWidth
              loading={cancelling}
              onClick={() => {
                setConfirmCancelOpen(false);
                onCancel();
              }}
            >
              Cancelar de todas formas
            </Button>
          </div>
        </div>
      ) : (
        <Button
          variant="ghost"
          fullWidth
          loading={cancelling}
          onClick={() => {
            if (isTimeoutPendingRecent) {
              setConfirmCancelOpen(true);
              return;
            }
            onCancel();
          }}
        >
          Cancelar orden
        </Button>
      )}
    </div>
  );
}
