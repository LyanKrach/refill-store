/**
 * Verificador de Pagos (Admin):
 *  - Bloque A: Consulta rápida en Pabilo (BDV / Binance Pay) + cruce en Firestore.
 *  - Bloque B: Quemar referencia suelta en `paymentRefs` (contingencia bancaria).
 *  - Puente en 1 clic hacia `ManualOrderModal` con datos precargados.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Flame,
  Link2,
  Search,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { FieldWrapper, Input } from '@/components/ui/Field';
import {
  BurnReferenceCard,
  type BurnReferencePrefill,
} from '@/components/admin/BurnReferenceCard';
import {
  ManualOrderModal,
  type ManualOrderPrefill,
} from '@/components/admin/ManualOrderModal';
import { useDocumentTitle } from '@/hooks/useMisc';
import { useAuth } from '@/providers/AuthProvider';
import { useConfig } from '@/providers/ConfigProvider';
import {
  checkAdminPayment,
  type CheckAdminPaymentResponse,
} from '@/hooks/useAdmin';
import { ROUTES } from '@/lib/constants';
import { formatBs, formatUsd } from '@/lib/format';
import { cn, errorMessage } from '@/lib/utils';

type VerifierAccount = 'bdv' | 'binance';

function parseDecimal(raw: string): number {
  const normalized = raw.trim().replace(/\s+/g, '');
  if (!normalized) return 0;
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
  const value = Number(clean);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function stripLeadingZeros(ref: string): string {
  return ref.replace(/^0+(?=\d)/, '');
}

export function AdminPaymentVerifier() {
  useDocumentTitle('Admin · Verificador de Pagos');
  const { isAdmin } = useAuth();
  const { config } = useConfig();
  const effectiveRate = Number(config?.rate ?? 0);

  const [account, setAccount] = useState<VerifierAccount>('bdv');
  const [reference, setReference] = useState('');
  const [expectedAmount, setExpectedAmount] = useState('');
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkResult, setCheckResult] = useState<CheckAdminPaymentResponse | null>(null);

  const [burnPrefill, setBurnPrefill] = useState<BurnReferencePrefill | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalPrefill, setModalPrefill] = useState<ManualOrderPrefill | null>(null);

  const handleVerify = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setCheckError(null);
    setCheckResult(null);

    const cleaned =
      account === 'binance'
        ? reference.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
        : reference.replace(/\D/g, '');
    if (cleaned.length < 4) {
      setCheckError(
        account === 'binance'
          ? 'Ingresa al menos 4 caracteres del ID de orden Binance.'
          : 'Ingresa al menos 4 dígitos de la referencia bancaria.'
      );
      return;
    }

    const expectedParsed = parseDecimal(expectedAmount);
    setChecking(true);
    try {
      const res = await checkAdminPayment({
        reference: cleaned,
        expectedAmountBs: expectedParsed > 0 ? expectedParsed : null,
        account,
      });
      setCheckResult(res);
    } catch (err) {
      setCheckError(errorMessage(err));
    } finally {
      setChecking(false);
    }
  };

  const openModalWithVerifiedPayment = (res: CheckAdminPaymentResponse) => {
    const isBinance = res.account === 'binance';
    const bankRef = res.bankReferenceId?.trim() || null;
    const altRefs =
      bankRef && stripLeadingZeros(bankRef) !== stripLeadingZeros(res.reference)
        ? [bankRef]
        : [];
    const bsValue = res.amountBs && res.amountBs > 0 ? res.amountBs.toFixed(2) : '';
    const usdValue =
      isBinance && res.amountUsdt && res.amountUsdt > 0
        ? res.amountUsdt.toFixed(2)
        : res.amountUsd && res.amountUsd > 0
          ? res.amountUsd.toFixed(2)
          : '';

    setModalPrefill({
      key: Date.now(),
      itemMode: 'custom',
      source: 'whatsapp',
      ledgerMode: isBinance ? 'none' : 'create_new',
      offLedgerMethod: isBinance ? 'binance_pay' : undefined,
      reference: res.reference,
      alternateReferences: altRefs,
      paidBs: bsValue,
      saleAmountBs: bsValue,
      priceUsd: usdValue,
      verifyWithPabilo: false,
      preverifiedPabilo:
        res.pabiloPaymentId || res.bankReferenceId
          ? {
              pabiloPaymentId: res.pabiloPaymentId ?? null,
              bankReferenceId: res.bankReferenceId ?? null,
            }
          : null,
    });
    setModalOpen(true);
  };

  const openModalWithOrphanLedger = (res: CheckAdminPaymentResponse) => {
    const bsValue =
      res.ledgerAmountBs && res.ledgerAmountBs > 0
        ? res.ledgerAmountBs.toFixed(2)
        : res.amountBs && res.amountBs > 0
          ? res.amountBs.toFixed(2)
          : '';

    setModalPrefill({
      key: Date.now(),
      itemMode: 'custom',
      source: 'whatsapp',
      ledgerMode: 'link_existing',
      existingLedgerId: res.existingLedgerId ?? null,
      existingLedgerItem: res.existingLedgerId
        ? {
            id: res.existingLedgerId,
            type: 'inflow',
            accountKey: res.ledgerAccountKey || '',
            accountLabel: res.bank || 'Banco de Venezuela',
            bankCode: '0102',
            bankName: res.bank || 'Banco de Venezuela',
            cedula: '',
            phone: '',
            amountBs: Number(res.ledgerAmountBs ?? res.amountBs ?? 0),
            source: 'whatsapp',
            orderId: res.existingOrderId ?? null,
            orderCode: res.existingOrderCode ?? null,
            reference: res.reference,
            note: null,
            createdAt: null,
            createdBy: null,
          }
        : null,
      reference: res.reference,
      paidBs: bsValue,
      saleAmountBs: bsValue,
      bankAccountId: res.ledgerAccountKey || undefined,
      verifyWithPabilo: false,
      preverifiedPabilo: null,
    });
    setModalOpen(true);
  };

  const prefillBurnCard = (res: CheckAdminPaymentResponse) => {
    const bankRef = res.bankReferenceId?.trim() || null;
    const alt =
      bankRef && stripLeadingZeros(bankRef) !== stripLeadingZeros(res.reference)
        ? bankRef
        : '';
    setBurnPrefill({
      key: Date.now(),
      reference: res.reference,
      alternateReferences: alt,
      amountBs: res.amountBs && res.amountBs > 0 ? res.amountBs.toFixed(2) : '',
      note: 'Verificada y quemada desde Verificador',
    });
  };

  const hasRealOrder = Boolean(
    checkResult &&
      !checkResult.isOrphanLedger &&
      checkResult.existingOrderId &&
      !checkResult.existingOrderId.startsWith('cmp_') &&
      checkResult.existingOrderId !== 'admin_manual_contingency'
  );

  const bankRefDiffers = Boolean(
    checkResult?.bankReferenceId &&
      stripLeadingZeros(checkResult.bankReferenceId) !==
        stripLeadingZeros(checkResult.reference)
  );

  return (
    <div className="min-w-0 max-w-full space-y-6 overflow-x-hidden">
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold uppercase tracking-widest text-red-400">
            Herramientas de caja
          </p>
          <h1 className="mt-1 break-words font-display text-2xl font-bold text-white sm:text-3xl">
            Verificador de Pagos
          </h1>
          <p className="mt-1 whitespace-normal break-words text-sm text-slate-400">
            Consulta pagos en Pabilo, revisa su estado en el sistema o quema referencias sueltas.
          </p>
        </div>
        <div className="min-w-0 max-w-full self-start break-words rounded-xl border border-base-600 bg-base-800 px-3.5 py-2 text-xs text-slate-300 sm:self-auto">
          Tasa activa:{' '}
          <span className="tabular font-bold text-white">
            {effectiveRate > 0 ? `${formatBs(effectiveRate)} / USD` : 'No disponible'}
          </span>
        </div>
      </div>

      {/* Bloque A: Consulta rápida en Pabilo */}
      <Card className="min-w-0 max-w-full overflow-x-hidden p-4 sm:p-6">
        <CardHeader
          icon={<Search className="h-5 w-5" aria-hidden />}
          title="Consulta rápida en Pabilo"
          description="Verifica una referencia antes de registrar la venta manual o quemarla en contingencia."
        />

        <div className="mt-4 grid min-w-0 max-w-md grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => {
              setAccount('bdv');
              setCheckResult(null);
              setCheckError(null);
            }}
            className={cn(
              'min-w-0 rounded-xl border px-3 py-2.5 text-left transition',
              account === 'bdv'
                ? 'border-neon-red bg-neon-red/15 text-white'
                : 'border-base-600 bg-base-900/60 text-slate-400 hover:border-base-500 hover:text-slate-200'
            )}
          >
            <p className="break-words text-xs font-bold">Pago Móvil · Pabilo</p>
            <p className="mt-0.5 text-[11px] opacity-80">BDV (VES)</p>
          </button>

          <button
            type="button"
            onClick={() => {
              setAccount('binance');
              setCheckResult(null);
              setCheckError(null);
            }}
            className={cn(
              'min-w-0 rounded-xl border px-3 py-2.5 text-left transition',
              account === 'binance'
                ? 'border-amber-400 bg-amber-500/15 text-white'
                : 'border-base-600 bg-base-900/60 text-slate-400 hover:border-base-500 hover:text-slate-200'
            )}
          >
            <p className="break-words text-xs font-bold">Binance Pay</p>
            <p className="mt-0.5 text-[11px] opacity-80">Order ID (USDT)</p>
          </button>
        </div>

        <form onSubmit={handleVerify} className="mt-4 grid min-w-0 max-w-full gap-3 sm:grid-cols-12">
          <div className="min-w-0 sm:col-span-6">
            <FieldWrapper
              label={
                account === 'binance' ? 'ID de orden Binance *' : 'Referencia bancaria *'
              }
            >
              <Input
                value={reference}
                onChange={(e) => {
                  setReference(e.target.value);
                  if (checkResult) setCheckResult(null);
                  if (checkError) setCheckError(null);
                }}
                placeholder={account === 'binance' ? 'Ej. 29401234567890' : 'Ej. 008519223433'}
                className="font-mono"
              />
            </FieldWrapper>
          </div>
          <div className="min-w-0 sm:col-span-3">
            <FieldWrapper
              label={
                account === 'binance'
                  ? 'Monto esperado USDT (opc.)'
                  : 'Monto esperado Bs (opc.)'
              }
            >
              <Input
                value={expectedAmount}
                onChange={(e) => setExpectedAmount(e.target.value)}
                placeholder="Auto"
                inputMode="decimal"
              />
            </FieldWrapper>
          </div>
          <div className="flex min-w-0 items-end sm:col-span-3">
            <Button type="submit" loading={checking} className="w-full">
              <Search className="h-4 w-4" aria-hidden />
              Verificar
            </Button>
          </div>
        </form>

        {checkError && (
          <div className="mt-4 flex min-w-0 max-w-full items-start gap-2.5 break-words rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">
            <XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{checkError}</span>
          </div>
        )}

        {checkResult && (
          <div
            className={cn(
              'mt-4 space-y-4 rounded-2xl border p-4',
              checkResult.verified && checkResult.isNew
                ? 'border-emerald-500/40 bg-emerald-500/10'
                : checkResult.isOrphanLedger
                  ? 'border-sky-500/40 bg-sky-500/10'
                  : checkResult.alreadyUsed
                    ? 'border-amber-500/40 bg-amber-500/10'
                    : 'border-red-500/40 bg-red-500/10'
            )}
          >
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  {checkResult.verified && checkResult.isNew ? (
                    <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-400" aria-hidden />
                  ) : checkResult.isOrphanLedger ? (
                    <Link2 className="h-5 w-5 shrink-0 text-sky-300" aria-hidden />
                  ) : checkResult.alreadyUsed ? (
                    <AlertTriangle className="h-5 w-5 shrink-0 text-amber-300" aria-hidden />
                  ) : (
                    <XCircle className="h-5 w-5 shrink-0 text-red-300" aria-hidden />
                  )}
                  <span className="text-sm font-bold text-white">
                    {checkResult.verified && checkResult.isNew
                      ? 'Válido / Nuevo en Pabilo'
                      : checkResult.isOrphanLedger
                        ? 'Ingreso huérfano en Caja Bs'
                        : checkResult.alreadyUsed
                          ? 'Ya consumido'
                          : 'No encontrado'}
                  </span>
                  {checkResult.verified && checkResult.isNew && (
                    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/20 px-2 py-0.5 text-[11px] font-semibold text-emerald-200">
                      <ShieldCheck className="h-3 w-3" aria-hidden />
                      Libre en sistema
                    </span>
                  )}
                </div>
                <p className="break-words text-xs text-slate-200">{checkResult.message}</p>
              </div>

              {checkResult.account === 'binance' && checkResult.amountUsdt !== null && checkResult.amountUsdt !== undefined ? (
                <div className="text-right">
                  <p className="tabular text-lg font-bold text-white">
                    {formatUsd(checkResult.amountUsdt)} USDT
                  </p>
                  <p className="text-[11px] text-slate-300">Binance Pay</p>
                </div>
              ) : checkResult.amountBs !== null ? (
                <div className="text-right">
                  <p className="tabular text-lg font-bold text-white">
                    {formatBs(checkResult.amountBs)}
                  </p>
                  {checkResult.amountUsd !== null && (
                    <p className="tabular text-[11px] text-slate-300">
                      ≈ {formatUsd(checkResult.amountUsd)}
                    </p>
                  )}
                </div>
              ) : null}
            </div>

            <div className="grid min-w-0 gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-xl border border-white/10 bg-base-900/50 px-3 py-2">
                <span className="block text-[10px] uppercase tracking-wide text-slate-400">
                  Referencia consultada
                </span>
                <span className="break-all font-mono font-semibold text-white">
                  {checkResult.reference}
                </span>
              </div>
              {bankRefDiffers && (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/30 px-3 py-2">
                  <span className="block text-[10px] uppercase tracking-wide text-emerald-300">
                    Ref bancaria (completa)
                  </span>
                  <span className="break-all font-mono font-semibold text-emerald-200">
                    {checkResult.bankReferenceId}
                  </span>
                </div>
              )}
              {checkResult.pabiloPaymentId && (
                <div className="rounded-xl border border-white/10 bg-base-900/50 px-3 py-2">
                  <span className="block text-[10px] uppercase tracking-wide text-slate-400">
                    ID Pabilo
                  </span>
                  <span className="break-all font-mono text-slate-200">
                    {checkResult.pabiloPaymentId}
                  </span>
                </div>
              )}
              <div className="rounded-xl border border-white/10 bg-base-900/50 px-3 py-2">
                <span className="block text-[10px] uppercase tracking-wide text-slate-400">
                  Banco / Fecha
                </span>
                <span className="break-words text-slate-200">
                  {checkResult.bank || '—'} · {checkResult.date}
                </span>
              </div>
            </div>

            {/* Acciones según resultado */}
            <div className="flex flex-wrap gap-2">
              {hasRealOrder && checkResult.existingOrderId && (
                <Link
                  to={ROUTES.adminOrder(checkResult.existingOrderId)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500/20 px-3.5 py-2 text-xs font-semibold text-amber-200 ring-1 ring-amber-400/40 transition hover:bg-amber-500/30"
                >
                  Ver orden {checkResult.existingOrderCode || checkResult.existingOrderId}
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                </Link>
              )}

              {isAdmin && checkResult.isOrphanLedger && checkResult.existingLedgerId && (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => openModalWithOrphanLedger(checkResult)}
                  leftIcon={<Link2 className="h-4 w-4" aria-hidden />}
                >
                  Vincular ingreso y registrar venta
                </Button>
              )}

              {isAdmin && checkResult.verified && checkResult.isNew && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="success"
                    onClick={() => openModalWithVerifiedPayment(checkResult)}
                    rightIcon={<ArrowRight className="h-4 w-4" aria-hidden />}
                  >
                    Registrar venta con este pago
                  </Button>
                  {checkResult.account !== 'binance' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => prefillBurnCard(checkResult)}
                      leftIcon={<Flame className="h-4 w-4 text-amber-400" aria-hidden />}
                    >
                      Solo quemar en paymentRefs
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </Card>

      {/* Bloque B: Quemar referencia suelta (Contingencia bancaria) */}
      {isAdmin && <BurnReferenceCard prefill={burnPrefill} />}

      <ManualOrderModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        initialPrefill={modalPrefill}
      />
    </div>
  );
}
