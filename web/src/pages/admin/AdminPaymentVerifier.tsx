/**
 * Verificador de Pagos / Venta Directa (fuera de catálogo).
 *
 * Permite verificar pagos bancarios en Pabilo antes de crear la orden,
 * calcular ganancia neta en vivo (costo en USD o Bs), vincular automáticamente
 * la orden a la cuenta del cliente si su correo o teléfono está registrado y
 * contabilizar en Caja / Dashboard sin doble conteo.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  BadgeCheck,
  Banknote,
  CheckCircle2,
  ExternalLink,
  Info,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  UserCheck,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Card, CardHeader } from '@/components/ui/Card';
import { BurnReferenceCard } from '@/components/admin/BurnReferenceCard';
import { FieldWrapper, Input, Textarea } from '@/components/ui/Field';
import { ApiError } from '@/lib/api';
import { ROUTES } from '@/lib/constants';
import { formatBs, formatDateTime, formatUsd } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useAuth } from '@/providers/AuthProvider';
import { useConfig } from '@/providers/ConfigProvider';
import {
  checkAdminPayment,
  lookupAdminPaymentCustomer,
  useAdminPaymentVerifierRecent,
  useRegisterAdminDirectSale,
  type CheckAdminPaymentResponse,
  type DirectSaleCostCurrency,
  type DirectSalePaymentMethod,
  type LookupAdminCustomerResponse,
  type RegisterAdminDirectSaleResponse,
} from '@/hooks/useAdmin';

function parsePositiveNumber(raw: string): number {
  const normalized = raw.trim().replace(/\s+/g, '');
  if (!normalized) return 0;
  // Soporta formato 1.234,56 o 1234.56
  const lastComma = normalized.lastIndexOf(',');
  const lastDot = normalized.lastIndexOf('.');
  let clean = normalized;
  if (lastComma > -1 && lastDot > -1) {
    clean =
      lastComma > lastDot
        ? normalized.replace(/\./g, '').replace(',', '.')
        : normalized.replace(/,/g, '');
  } else if (lastComma > -1) {
    clean = normalized.replace(',', '.');
  }
  const num = Number(clean);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

const METHOD_OPTIONS: Array<{
  id: DirectSalePaymentMethod;
  label: string;
  hint: string;
}> = [
  { id: 'pago_movil', label: 'Pago Móvil · Pabilo', hint: 'Verifica en banco y suma en Caja Bs' },
  { id: 'binance', label: 'Binance Pay', hint: 'Registra venta y utilidad sin alterar Caja Bs' },
  { id: 'efectivo', label: 'Efectivo / Otro', hint: 'Venta manual fuera de banco BDV' },
];

export function AdminPaymentVerifier() {
  const { isAdmin } = useAuth();
  const { config } = useConfig();
  const activeRate = Number(config?.rate ?? 0);

  // Bloque 1 — Pago
  const [paymentMethod, setPaymentMethod] = useState<DirectSalePaymentMethod>('pago_movil');
  const [reference, setReference] = useState('');
  const [expectedAmountBs, setExpectedAmountBs] = useState('');
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkResult, setCheckResult] = useState<CheckAdminPaymentResponse | null>(null);
  const [skipBankVerification, setSkipBankVerification] = useState(false);

  // Bloque 2 — Detalle venta y costos
  const [productName, setProductName] = useState('');
  const [notes, setNotes] = useState('');
  const [salePriceBsInput, setSalePriceBsInput] = useState('');
  const [salePriceUsdInput, setSalePriceUsdInput] = useState('');
  const [costInput, setCostInput] = useState('');
  const [costCurrency, setCostCurrency] = useState<DirectSaleCostCurrency>('USD');

  // Bloque 3 — Cliente (vinculación automática)
  const [customerEmail, setCustomerEmail] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [lookingUpCustomer, setLookingUpCustomer] = useState(false);
  const [customerLookup, setCustomerLookup] = useState<LookupAdminCustomerResponse | null>(null);

  // Registro final
  const [registerError, setRegisterError] = useState<string | null>(null);
  const [registered, setRegistered] = useState<RegisterAdminDirectSaleResponse | null>(null);

  const recentQuery = useAdminPaymentVerifierRecent(20);
  const registerMutation = useRegisterAdminDirectSale();

  const effectiveRate = checkResult?.exchangeRate || activeRate;

  // Lookup automático con debounce al escribir correo o teléfono
  useEffect(() => {
    const emailTrim = customerEmail.trim();
    const phoneTrim = customerPhone.trim();
    const phoneDigits = phoneTrim.replace(/\D/g, '');
    const emailReady = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailTrim);
    const phoneReady = phoneDigits.length >= 10;

    if (!emailReady && !phoneReady) {
      setCustomerLookup(null);
      setLookingUpCustomer(false);
      return;
    }

    let cancelled = false;
    setLookingUpCustomer(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await lookupAdminPaymentCustomer({
          email: emailReady ? emailTrim : undefined,
          phone: phoneReady ? phoneTrim : undefined,
        });
        if (!cancelled) setCustomerLookup(res);
      } catch {
        if (!cancelled) setCustomerLookup(null);
      } finally {
        if (!cancelled) setLookingUpCustomer(false);
      }
    }, 450);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [customerEmail, customerPhone]);

  // Cálculos financieros en vivo
  const financials = useMemo(() => {
    const saleBs = parsePositiveNumber(salePriceBsInput);
    const saleUsd = parsePositiveNumber(salePriceUsdInput);
    const costRaw = parsePositiveNumber(costInput);

    const resolvedSaleBs =
      saleBs > 0 ? saleBs : saleUsd > 0 && effectiveRate > 0 ? saleUsd * effectiveRate : 0;
    const resolvedSaleUsd =
      saleUsd > 0 ? saleUsd : saleBs > 0 && effectiveRate > 0 ? saleBs / effectiveRate : 0;

    const costUsd =
      costCurrency === 'USD' ? costRaw : effectiveRate > 0 ? costRaw / effectiveRate : 0;
    const costBs =
      costCurrency === 'BS' ? costRaw : effectiveRate > 0 ? costRaw * effectiveRate : 0;

    const profitUsd = resolvedSaleUsd - costUsd;
    const profitBs = resolvedSaleBs - costBs;
    const marginPct = resolvedSaleUsd > 0 ? (profitUsd / resolvedSaleUsd) * 100 : 0;

    return {
      saleBs: resolvedSaleBs,
      saleUsd: resolvedSaleUsd,
      costUsd,
      costBs,
      profitUsd,
      profitBs,
      marginPct,
    };
  }, [salePriceBsInput, salePriceUsdInput, costInput, costCurrency, effectiveRate]);

  function handleSaleBsChange(val: string) {
    setSalePriceBsInput(val);
    const n = parsePositiveNumber(val);
    if (n > 0 && effectiveRate > 0) {
      setSalePriceUsdInput((n / effectiveRate).toFixed(2));
    } else if (!val.trim()) {
      setSalePriceUsdInput('');
    }
  }

  function handleSaleUsdChange(val: string) {
    setSalePriceUsdInput(val);
    const n = parsePositiveNumber(val);
    if (n > 0 && effectiveRate > 0) {
      setSalePriceBsInput((n * effectiveRate).toFixed(2));
    } else if (!val.trim()) {
      setSalePriceBsInput('');
    }
  }

  async function handleVerifyPabilo() {
    setCheckError(null);
    setRegistered(null);
    setSkipBankVerification(false);
    const digits = reference.replace(/\D/g, '');
    if (digits.length < 4) {
      setCheckError('Ingresa una referencia bancaria válida (mínimo 4 dígitos).');
      return;
    }

    setChecking(true);
    try {
      const expAmount = parsePositiveNumber(expectedAmountBs);
      const res = await checkAdminPayment({
        reference: digits,
        expectedAmountBs: expAmount > 0 ? expAmount : null,
      });
      setCheckResult(res);
      setReference(res.reference);
      if (res.verified && res.amountBs && res.amountBs > 0) {
        setSalePriceBsInput(res.amountBs.toFixed(2));
        if (res.amountUsd && res.amountUsd > 0) {
          setSalePriceUsdInput(res.amountUsd.toFixed(2));
        } else if (res.exchangeRate > 0) {
          setSalePriceUsdInput((res.amountBs / res.exchangeRate).toFixed(2));
        }
      }
    } catch (err) {
      setCheckResult(null);
      setCheckError(
        err instanceof ApiError
          ? err.message
          : 'No se pudo consultar Pabilo. Intenta nuevamente.'
      );
    } finally {
      setChecking(false);
    }
  }

  function handleResetForm() {
    setReference('');
    setExpectedAmountBs('');
    setCheckResult(null);
    setCheckError(null);
    setSkipBankVerification(false);
    setProductName('');
    setNotes('');
    setSalePriceBsInput('');
    setSalePriceUsdInput('');
    setCostInput('');
    setCustomerEmail('');
    setCustomerPhone('');
    setCustomerName('');
    setCustomerLookup(null);
    setRegisterError(null);
    setRegistered(null);
  }

  async function handleRegisterSale(e: React.FormEvent) {
    e.preventDefault();
    setRegisterError(null);

    if (!productName.trim()) {
      setRegisterError('Indica qué producto o servicio vendiste.');
      return;
    }
    if (paymentMethod === 'pago_movil' && reference.replace(/\D/g, '').length < 4) {
      setRegisterError('La referencia bancaria es obligatoria para Pago Móvil.');
      return;
    }
    if (financials.saleBs <= 0 && financials.saleUsd <= 0) {
      setRegisterError('Ingresa un precio de venta válido mayor a 0.');
      return;
    }
    if (checkResult?.alreadyUsed) {
      setRegisterError('Esa referencia ya fue utilizada en otra orden.');
      return;
    }

    try {
      const res = await registerMutation.mutateAsync({
        productName: productName.trim(),
        notes: notes.trim() || null,
        paymentMethod,
        paymentReference: reference.trim() || null,
        skipBankVerification: paymentMethod === 'pago_movil' ? skipBankVerification : false,
        salePriceBs: financials.saleBs > 0 ? Number(financials.saleBs.toFixed(2)) : null,
        salePriceUsd: financials.saleUsd > 0 ? Number(financials.saleUsd.toFixed(2)) : null,
        costAmount: parsePositiveNumber(costInput),
        costCurrency,
        customerEmail: customerEmail.trim() || null,
        customerPhone: customerPhone.trim() || null,
        customerName: customerName.trim() || null,
      });
      setRegistered(res);
    } catch (err) {
      setRegisterError(
        err instanceof ApiError
          ? err.message
          : 'No se pudo registrar la orden. Revisa los datos e intenta de nuevo.'
      );
    }
  }

  const recentItems = recentQuery.data?.items ?? [];
  const recentTotals = recentQuery.data?.totals;

  return (
    <div className="min-w-0 max-w-full space-y-6 overflow-x-hidden">
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold uppercase tracking-widest text-red-400">
            Ventas fuera de catálogo
          </p>
          <h1 className="mt-1 break-words font-display text-2xl font-bold text-white sm:text-3xl">
            Verificador de Pagos / Venta Directa
          </h1>
          <p className="mt-1 whitespace-normal break-words text-sm text-slate-400">
            Verifica referencias en Pabilo, calcula tu ganancia al instante y registra la orden en
            Caja y Dashboard sin doble conteo.
          </p>
        </div>
        <div className="min-w-0 max-w-full self-start break-words rounded-xl border border-base-600 bg-base-800 px-3.5 py-2 text-xs text-slate-300 sm:self-auto">
          Tasa activa:{' '}
          <span className="font-bold text-white tabular">
            {effectiveRate > 0 ? `${formatBs(effectiveRate)} / USD` : 'No disponible'}
          </span>
        </div>
      </div>

      {/* Tarjeta de contingencia bancaria: quema directa de referencias */}
      {isAdmin && <BurnReferenceCard />}

      {/* Confirmación de orden registrada */}
      {registered && (
        <Card className="min-w-0 max-w-full overflow-x-hidden border-emerald-500/40 bg-emerald-500/10 p-4 sm:p-5">
          <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1 space-y-1 break-words">
              <div className="flex items-center gap-2 text-emerald-300">
                <CheckCircle2 className="h-5 w-5 shrink-0" />
                <span className="text-sm font-bold uppercase tracking-wide">
                  Orden registrada en Caja
                </span>
              </div>
              <p className="break-words font-display text-xl font-bold text-white">
                {registered.order.code} · {registered.order.productName}
              </p>
              <p className="text-xs text-emerald-100/80">
                Venta: {formatBs(registered.financials.salePriceBs)} (
                {formatUsd(registered.financials.salePriceUsd)}) · Ganancia:{' '}
                <span className="font-bold">
                  {formatUsd(registered.financials.profitUsd)} ({formatBs(registered.financials.profitBs)})
                </span>
                {registered.customerLookup.found
                  ? ` · Vinculada a ${registered.customerLookup.user?.displayName || registered.customerLookup.user?.email}`
                  : ' · Venta directa (invitado)'}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link
                to={ROUTES.adminOrder(registered.order.id)}
                className="inline-flex items-center gap-2 rounded-xl bg-white/10 px-4 py-2 text-sm font-semibold text-white transition hover:bg-white/20"
              >
                Ver orden
                <ExternalLink className="h-4 w-4" />
              </Link>
              <Button variant="secondary" onClick={handleResetForm}>
                <RefreshCw className="h-4 w-4" />
                Registrar otra
              </Button>
            </div>
          </div>
        </Card>
      )}

      <form onSubmit={handleRegisterSale} className="grid min-w-0 max-w-full gap-6 lg:grid-cols-5">
        {/* Columna izquierda: Bloque 1 y Bloque 3 */}
        <div className="min-w-0 max-w-full space-y-6 lg:col-span-3">
          {/* Bloque 1: Verificación de Pago */}
          <Card className="min-w-0 max-w-full overflow-x-hidden p-4 sm:p-6">
            <CardHeader
              icon={<Search className="h-5 w-5" />}
              title="1. Verificación de Pago"
              description="Selecciona el método y consulta la referencia en Pabilo antes de guardar."
            />

            <div className="mt-4 grid min-w-0 max-w-full gap-2 sm:grid-cols-3">
              {METHOD_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setPaymentMethod(opt.id);
                    setCheckResult(null);
                    setCheckError(null);
                    setSkipBankVerification(false);
                  }}
                  className={cn(
                    'w-full min-w-0 max-w-full whitespace-normal break-words rounded-xl border px-3 py-2.5 text-left transition',
                    paymentMethod === opt.id
                      ? 'border-neon-red bg-neon-red/15 text-white shadow-[0_0_0_1px_rgba(255,0,0,0.25)]'
                      : 'border-base-600 bg-base-900/60 text-slate-400 hover:border-base-500 hover:text-slate-200'
                  )}
                >
                  <p className="break-words text-xs font-bold">{opt.label}</p>
                  <p className="mt-0.5 break-words text-[11px] opacity-80">{opt.hint}</p>
                </button>
              ))}
            </div>

            <div className="mt-4 grid min-w-0 max-w-full gap-3 sm:grid-cols-12">
              <div className="min-w-0 sm:col-span-6">
                <FieldWrapper
                  label={
                    paymentMethod === 'pago_movil'
                      ? 'Referencia bancaria *'
                      : 'Referencia / comprobante (opcional)'
                  }
                >
                  <Input
                    value={reference}
                    onChange={(e) => {
                      setReference(e.target.value);
                      if (checkResult) setCheckResult(null);
                    }}
                    placeholder={
                      paymentMethod === 'pago_movil' ? 'Ej. 008519223433' : 'ID de operación'
                    }
                    className="font-mono"
                  />
                </FieldWrapper>
              </div>
              <div className="min-w-0 sm:col-span-3">
                <FieldWrapper label="Monto esperado Bs (opc.)">
                  <Input
                    value={expectedAmountBs}
                    onChange={(e) => setExpectedAmountBs(e.target.value)}
                    placeholder="Auto"
                    inputMode="decimal"
                  />
                </FieldWrapper>
              </div>
              <div className="flex min-w-0 items-end sm:col-span-3">
                {paymentMethod === 'pago_movil' && (
                  <Button
                    type="button"
                    onClick={handleVerifyPabilo}
                    loading={checking}
                    className="w-full"
                  >
                    <Search className="h-4 w-4" />
                    Verificar
                  </Button>
                )}
              </div>
            </div>

            {checkError && (
              <div className="mt-4 flex min-w-0 max-w-full items-start gap-2.5 break-words rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">
                <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="min-w-0 break-words">{checkError}</span>
              </div>
            )}

            {checkResult && checkResult.verified && (
              <div className="mt-4 min-w-0 max-w-full break-words rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4">
                <div className="flex items-center gap-2 text-emerald-300">
                  <CheckCircle2 className="h-5 w-5 shrink-0" />
                  <span className="text-sm font-bold">Pago verificado y disponible</span>
                </div>
                <div className="mt-2 grid min-w-0 gap-2 text-sm text-slate-200 sm:grid-cols-3">
                  <div className="min-w-0">
                    <p className="text-[11px] uppercase tracking-wider text-slate-400">Monto real</p>
                    <p className="font-bold text-white tabular">
                      {checkResult.amountBs ? formatBs(checkResult.amountBs) : '—'}
                    </p>
                  </div>
                  <div className="min-w-0">
                    <p className="text-[11px] uppercase tracking-wider text-slate-400">
                      Equivalente USD
                    </p>
                    <p className="font-bold text-emerald-300 tabular">
                      {checkResult.amountUsd ? formatUsd(checkResult.amountUsd) : '—'}
                    </p>
                  </div>
                  <div className="min-w-0">
                    <p className="text-[11px] uppercase tracking-wider text-slate-400">
                      Referencia / Fecha
                    </p>
                    <p className="break-all font-mono text-xs text-slate-200 sm:break-words">
                      {checkResult.reference} · {checkResult.date}
                    </p>
                  </div>
                </div>
              </div>
            )}

            {checkResult && checkResult.alreadyUsed && (
              <div className="mt-4 min-w-0 max-w-full break-words rounded-xl border border-amber-500/40 bg-amber-500/10 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-amber-300">
                    <AlertTriangle className="h-5 w-5" />
                    <span className="text-sm font-bold">Referencia ya utilizada</span>
                  </div>
                  {checkResult.existingOrderId && (
                    <Link
                      to={ROUTES.adminOrder(checkResult.existingOrderId)}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-400/40 bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-amber-200 hover:bg-amber-500/25"
                    >
                      Ver orden {checkResult.existingOrderCode || ''}
                      <ExternalLink className="h-3.5 w-3.5" />
                    </Link>
                  )}
                </div>
                <p className="mt-1.5 text-xs text-amber-100/80">{checkResult.message}</p>
              </div>
            )}

            {checkResult && !checkResult.verified && !checkResult.alreadyUsed && (
              <div className="mt-4 space-y-2.5 rounded-xl border border-red-500/40 bg-red-500/10 p-4">
                <div className="flex items-center gap-2 text-red-300">
                  <XCircle className="h-5 w-5" />
                  <span className="text-sm font-bold">Pago no encontrado en Pabilo</span>
                </div>
                <p className="text-xs text-red-100/85">{checkResult.message}</p>
                <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-slate-200">
                  <input
                    type="checkbox"
                    checked={skipBankVerification}
                    onChange={(e) => setSkipBankVerification(e.target.checked)}
                    className="h-4 w-4 rounded border-base-500 bg-base-900 text-neon-red focus:ring-neon-red"
                  />
                  Confirmo que ya revisé el banco y deseo registrar manualmente esta referencia
                </label>
              </div>
            )}
          </Card>

          {/* Bloque 3: Cliente (opcional) */}
          <Card className="min-w-0 max-w-full overflow-x-hidden p-4 sm:p-6">
            <CardHeader
              icon={<UserCheck className="h-5 w-5" />}
              title="3. Cliente (Opcional · Vinculación automática)"
              description="Si el correo o teléfono coincide con una cuenta registrada, la orden aparecerá en su sección Mis Órdenes."
            />

            <div className="mt-4 grid min-w-0 gap-3 sm:grid-cols-2">
              <FieldWrapper label="Correo electrónico" className="min-w-0">
                <Input
                  type="email"
                  value={customerEmail}
                  onChange={(e) => setCustomerEmail(e.target.value)}
                  placeholder="cliente@correo.com"
                />
              </FieldWrapper>
              <FieldWrapper label="Teléfono (WhatsApp)" className="min-w-0">
                <Input
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                  placeholder="0412-1234567 o +58 412..."
                />
              </FieldWrapper>
            </div>
            <div className="mt-3">
              <FieldWrapper label="Nombre del cliente (opcional)">
                <Input
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="Ej. Carlos Pérez"
                />
              </FieldWrapper>
            </div>

            {lookingUpCustomer && (
              <div className="mt-3 flex items-center gap-2 text-xs text-slate-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Buscando cuenta registrada…
              </div>
            )}

            {!lookingUpCustomer && customerLookup?.found && customerLookup.user && (
              <div className="mt-3 flex items-start gap-2.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3 text-xs text-emerald-200">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <span className="font-bold">Cliente registrado encontrado:</span>{' '}
                  {customerLookup.user.displayName || customerLookup.user.email}
                  {customerLookup.user.email ? ` (${customerLookup.user.email})` : ''} — esta
                  orden aparecerá en <strong>"Mis Órdenes"</strong>.
                </div>
              </div>
            )}

            {!lookingUpCustomer && customerLookup && !customerLookup.found && (
              <div className="mt-3 flex items-start gap-2.5 rounded-xl border border-base-600 bg-base-900/60 p-3 text-xs text-slate-300">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
                <span>
                  Sin cuenta registrada — se guardará como venta directa con estos datos de
                  contacto.
                </span>
              </div>
            )}
          </Card>
        </div>

        {/* Columna derecha: Bloque 2 — Detalle, Costo y Ganancia en vivo */}
        <div className="min-w-0 max-w-full space-y-6 lg:col-span-2">
          <Card className="min-w-0 max-w-full overflow-x-hidden p-4 sm:p-6">
            <CardHeader
              icon={<Sparkles className="h-5 w-5" />}
              title="2. Detalle y Ganancia"
              description="Se sincroniza automáticamente con la tasa activa."
            />

            <div className="mt-4 space-y-4">
              <FieldWrapper label="¿Qué vendiste? *">
                <Input
                  value={productName}
                  onChange={(e) => setProductName(e.target.value)}
                  placeholder="Ej. Cuenta Gemini Pro 1 mes"
                  required
                />
              </FieldWrapper>

              <div className="grid min-w-0 grid-cols-2 gap-3">
                <FieldWrapper label="Precio venta (Bs)" className="min-w-0">
                  <Input
                    value={salePriceBsInput}
                    onChange={(e) => handleSaleBsChange(e.target.value)}
                    placeholder="0.00"
                    inputMode="decimal"
                    className="tabular"
                  />
                </FieldWrapper>
                <FieldWrapper label="Precio venta (USD)" className="min-w-0">
                  <Input
                    value={salePriceUsdInput}
                    onChange={(e) => handleSaleUsdChange(e.target.value)}
                    placeholder="0.00"
                    inputMode="decimal"
                    className="tabular"
                  />
                </FieldWrapper>
              </div>

              <div>
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-medium text-slate-300">
                    Costo real de la venta
                  </label>
                  <div className="inline-flex rounded-lg border border-base-600 bg-base-900 p-0.5 text-[11px] font-bold">
                    {(['USD', 'BS'] as const).map((cur) => (
                      <button
                        key={cur}
                        type="button"
                        onClick={() => setCostCurrency(cur)}
                        className={cn(
                          'rounded-md px-2.5 py-1 transition',
                          costCurrency === cur
                            ? 'bg-neon-red text-white'
                            : 'text-slate-400 hover:text-white'
                        )}
                      >
                        {cur}
                      </button>
                    ))}
                  </div>
                </div>
                <Input
                  value={costInput}
                  onChange={(e) => setCostInput(e.target.value)}
                  placeholder={costCurrency === 'USD' ? '0.00 USD' : '0.00 Bs'}
                  inputMode="decimal"
                  className="tabular"
                />
              </div>

              <FieldWrapper label="Nota interna (opcional)">
                <Textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Detalle de entrega, proveedor, etc."
                  rows={2}
                />
              </FieldWrapper>

              {/* Resumen financiero en vivo */}
              <div className="rounded-xl border border-base-600 bg-base-900/90 p-4 space-y-2.5">
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>Venta</span>
                  <span className="font-semibold text-white tabular">
                    {formatBs(financials.saleBs)} · {formatUsd(financials.saleUsd)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>Costo</span>
                  <span className="font-semibold text-slate-200 tabular">
                    {formatBs(financials.costBs)} · {formatUsd(financials.costUsd)}
                  </span>
                </div>
                <div className="border-t border-base-700 pt-2.5">
                  <div className="flex items-end justify-between gap-2">
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                        Ganancia neta
                      </p>
                      <p
                        className={cn(
                          'font-display text-2xl font-extrabold tabular',
                          financials.profitUsd > 0
                            ? 'text-emerald-400'
                            : financials.profitUsd < 0
                              ? 'text-red-400'
                              : 'text-slate-200'
                        )}
                      >
                        {formatUsd(financials.profitUsd)}
                      </p>
                      <p className="text-xs text-slate-400 tabular">
                        {formatBs(financials.profitBs)}
                      </p>
                    </div>
                    <span
                      className={cn(
                        'rounded-full px-2.5 py-1 text-xs font-bold tabular',
                        financials.profitUsd > 0
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : financials.profitUsd < 0
                            ? 'bg-red-500/15 text-red-300'
                            : 'bg-base-700 text-slate-300'
                      )}
                    >
                      {financials.marginPct.toFixed(1)}% margen
                    </span>
                  </div>
                </div>
              </div>

              {registerError && (
                <div className="flex items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200">
                  <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{registerError}</span>
                </div>
              )}

              <Button
                type="submit"
                size="lg"
                loading={registerMutation.isPending}
                disabled={Boolean(checkResult?.alreadyUsed)}
                className="w-full"
              >
                <Banknote className="h-4 w-4" />
                Registrar orden en Caja
              </Button>
            </div>
          </Card>
        </div>
      </form>

      {/* Tabla de últimas ventas del verificador */}
      <Card className="min-w-0 max-w-full overflow-x-hidden p-4 sm:p-6">
        <CardHeader
          icon={<BadgeCheck className="h-5 w-5" />}
          title="Últimas ventas directas"
          description="Últimas 20 órdenes creadas desde este verificador."
          action={
            recentTotals && recentTotals.count > 0 ? (
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <span className="text-slate-400">
                  Ventas:{' '}
                  <strong className="text-white tabular">
                    {formatUsd(recentTotals.revenueUsd)}
                  </strong>
                </span>
                <span className="text-slate-400">
                  Ganancia:{' '}
                  <strong className="text-emerald-400 tabular">
                    {formatUsd(recentTotals.profitUsd)}
                  </strong>
                </span>
              </div>
            ) : null
          }
        />

        {recentQuery.isLoading ? (
          <div className="py-10 text-center text-sm text-slate-400">Cargando ventas recientes…</div>
        ) : recentItems.length === 0 ? (
          <div className="py-10 text-center text-sm text-slate-400">
            Aún no hay ventas registradas desde el verificador.
          </div>
        ) : (
          <div className="mt-4 max-w-full overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead>
                <tr className="border-b border-base-700 text-[11px] uppercase tracking-wider text-slate-400">
                  <th className="py-2.5 pr-3">Fecha</th>
                  <th className="py-2.5 pr-3">Orden</th>
                  <th className="py-2.5 pr-3">Producto</th>
                  <th className="py-2.5 pr-3 text-right">Venta</th>
                  <th className="py-2.5 pr-3 text-right">Costo</th>
                  <th className="py-2.5 pr-3 text-right">Ganancia</th>
                  <th className="py-2.5 pr-3">Cliente</th>
                  <th className="py-2.5 text-right">Detalle</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-base-700/60">
                {recentItems.map((item) => (
                  <tr key={item.id} className="hover:bg-base-800/50">
                    <td className="py-3 pr-3 text-xs text-slate-400 whitespace-nowrap">
                      {item.createdAtMs ? formatDateTime(item.createdAtMs) : '—'}
                    </td>
                    <td className="py-3 pr-3 font-mono text-xs font-semibold text-white whitespace-nowrap">
                      {item.code}
                    </td>
                    <td className="py-3 pr-3 text-slate-200">
                      <p className="font-medium">{item.productName}</p>
                      {item.paymentReference && (
                        <p className="font-mono text-[11px] text-slate-500">
                          Ref: {item.paymentReference}
                        </p>
                      )}
                    </td>
                    <td className="py-3 pr-3 text-right tabular whitespace-nowrap">
                      <p className="font-semibold text-white">{formatUsd(item.salePriceUsd)}</p>
                      <p className="text-[11px] text-slate-400">{formatBs(item.salePriceBs)}</p>
                    </td>
                    <td className="py-3 pr-3 text-right text-slate-300 tabular whitespace-nowrap">
                      {formatUsd(item.costUsd)}
                    </td>
                    <td className="py-3 pr-3 text-right tabular whitespace-nowrap">
                      <p
                        className={cn(
                          'font-bold',
                          item.profitUsd > 0
                            ? 'text-emerald-400'
                            : item.profitUsd < 0
                              ? 'text-red-400'
                              : 'text-slate-300'
                        )}
                      >
                        {formatUsd(item.profitUsd)}
                      </p>
                      <p className="text-[11px] text-slate-400">{item.marginPct.toFixed(1)}%</p>
                    </td>
                    <td className="py-3 pr-3 text-xs">
                      {item.customerLinked ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-semibold text-emerald-300">
                          <UserCheck className="h-3 w-3" />
                          Vinculado
                        </span>
                      ) : (
                        <span className="inline-flex rounded-full border border-base-600 bg-base-800 px-2 py-0.5 text-slate-400">
                          Invitado
                        </span>
                      )}
                    </td>
                    <td className="py-3 text-right">
                      <Link
                        to={ROUTES.adminOrder(item.id)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-red-400 hover:text-red-300"
                      >
                        Abrir
                        <ExternalLink className="h-3.5 w-3.5" />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
