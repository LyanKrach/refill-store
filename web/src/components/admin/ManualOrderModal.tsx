/**
 * Modal móvil-friendly para registrar ventas manuales del día a día (ej. TikTok,
 * productos fuera de catálogo, cierres sobre ingresos existentes en Caja Bs) y
 * órdenes manuales de contingencia desde Admin.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  HelpCircle,
  Link2,
  Loader2,
  PlusCircle,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Wallet,
  X,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Input, Select, Textarea } from '@/components/ui/Field';
import { SearchableSelect } from '@/components/ui/SearchableSelect';
import { ApiError } from '@/lib/api';
import { ROUTES } from '@/lib/constants';
import { formatBs, formatDateTime, formatUsd } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useConfig } from '@/providers/ConfigProvider';
import {
  lookupAdminPaymentCustomer,
  useAdminBankLedger,
  useAdminGames,
  useAdminProducts,
  useLinkableBankLedger,
  useManualCreateOrder,
  type LinkableBankLedgerItem,
  type LookupAdminCustomerResponse,
  type ManualCreateOrderResponse,
  type ManualDispatchMode,
  type ManualInitialStatus,
  type ManualItemMode,
  type ManualLedgerMode,
  type ManualOrderSource,
} from '@/hooks/useAdmin';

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
  const num = Number(clean);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function parseAlternateRefs(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

type OffLedgerMethodOption = 'binance_pay' | 'zinli' | 'wallet' | 'other';

const OFF_LEDGER_METHOD_META: Record<
  OffLedgerMethodOption,
  { method: 'binance_pay' | 'transfer' | 'wallet'; label: string }
> = {
  binance_pay: { method: 'binance_pay', label: 'Binance Pay' },
  zinli: { method: 'transfer', label: 'Zinli' },
  wallet: { method: 'wallet', label: 'Saldo a favor' },
  other: { method: 'transfer', label: 'Otro método' },
};

const SOURCE_OPTIONS: Array<{ value: ManualOrderSource; label: string }> = [
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'web', label: 'Web' },
  { value: 'transferencia', label: 'Transferencia' },
  { value: 'manual_admin', label: 'Manual Admin' },
];

type DeliveryChoice = 'completed' | 'awaiting_manual' | 'auto_dispatch';

export interface ManualOrderPrefill {
  key: number;
  itemMode?: ManualItemMode;
  source?: ManualOrderSource;
  ledgerMode?: ManualLedgerMode;
  offLedgerMethod?: OffLedgerMethodOption;
  existingLedgerId?: string | null;
  existingLedgerItem?: LinkableBankLedgerItem | null;
  reference?: string;
  alternateReferences?: string[];
  paidBs?: string;
  saleAmountBs?: string;
  priceUsd?: string;
  bankAccountId?: string;
  verifyWithPabilo?: boolean;
  preverifiedPabilo?: {
    pabiloPaymentId?: string | null;
    bankReferenceId?: string | null;
  } | null;
  note?: string;
}

interface ManualOrderModalProps {
  open: boolean;
  onClose: () => void;
  onCreated?: (orderId: string, orderCode: string) => void;
  initialPrefill?: ManualOrderPrefill | null;
}

export function ManualOrderModal({
  open,
  onClose,
  onCreated,
  initialPrefill,
}: ManualOrderModalProps) {
  const { config } = useConfig();
  const activeRate = Number(config?.rate ?? 0);

  const gamesQuery = useAdminGames();
  const ledgerQuery = useAdminBankLedger({});
  const createMutation = useManualCreateOrder();

  const [itemMode, setItemMode] = useState<ManualItemMode>('catalog');

  // Cliente
  const [userQuery, setUserQuery] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupResult, setLookupResult] = useState<LookupAdminCustomerResponse | null>(null);

  // Catálogo
  const [gameId, setGameId] = useState('');
  const [productId, setProductId] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [playerFields, setPlayerFields] = useState<Record<string, string>>({});

  // Manual / fuera de catálogo (ej. TikTok)
  const [customGameName, setCustomGameName] = useState('');
  const [customGameId, setCustomGameId] = useState('');
  const [customProductName, setCustomProductName] = useState('');
  const [targetPayload, setTargetPayload] = useState('');
  const [priceUsdInput, setPriceUsdInput] = useState('');
  const [costUsdInput, setCostUsdInput] = useState('');
  const [costCurrency, setCostCurrency] = useState<'USD' | 'BS'>('USD');

  // Pago, montos y Caja Bs
  const [source, setSource] = useState<ManualOrderSource>('whatsapp');
  const [ledgerMode, setLedgerMode] = useState<ManualLedgerMode>('create_new');
  const [offLedgerMethod, setOffLedgerMethod] = useState<OffLedgerMethodOption>('binance_pay');
  const [ledgerSearch, setLedgerSearch] = useState('');
  const [debouncedLedgerSearch, setDebouncedLedgerSearch] = useState('');
  const [selectedLedger, setSelectedLedger] = useState<LinkableBankLedgerItem | null>(null);
  const [bankAccountId, setBankAccountId] = useState('');

  const [saleAmountBsInput, setSaleAmountBsInput] = useState('');
  const [paidBsInput, setPaidBsInput] = useState('');
  const [paidBsTouched, setPaidBsTouched] = useState(false);
  const [markOverpaymentAsPendingRefund, setMarkOverpaymentAsPendingRefund] = useState(false);

  const [reference, setReference] = useState('');
  const [alternateRefsInput, setAlternateRefsInput] = useState('');
  const [verifyWithPabilo, setVerifyWithPabilo] = useState(true);
  const [preverifiedPabilo, setPreverifiedPabilo] = useState<{
    pabiloPaymentId?: string | null;
    bankReferenceId?: string | null;
  } | null>(null);
  const [deliveryChoice, setDeliveryChoice] = useState<DeliveryChoice>('completed');
  const [note, setNote] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [createdResult, setCreatedResult] = useState<ManualCreateOrderResponse | null>(null);

  const productsQuery = useAdminProducts(gameId || undefined);
  const linkableQuery = useLinkableBankLedger(
    debouncedLedgerSearch,
    open && ledgerMode === 'link_existing' && !createdResult
  );

  const games = useMemo(
    () => (gamesQuery.data?.games ?? []).filter((g) => g.id !== 'wallet'),
    [gamesQuery.data?.games]
  );
  const selectedGame = useMemo(
    () => games.find((g) => g.id === gameId) ?? null,
    [games, gameId]
  );
  const products = useMemo(
    () => (gameId ? (productsQuery.data?.products ?? []) : []),
    [gameId, productsQuery.data?.products]
  );
  const selectedProduct = useMemo(
    () => products.find((p) => p.id === productId) ?? null,
    [products, productId]
  );
  const accounts = ledgerQuery.data?.accounts ?? [];

  const parsedQty = Math.max(1, Math.min(10, Math.trunc(Number(quantity) || 1)));
  const catalogUsd = selectedProduct ? selectedProduct.priceUsd * parsedQty : 0;
  const catalogCostUsd = selectedProduct ? selectedProduct.costUsd * parsedQty : 0;
  const catalogBs = catalogUsd > 0 && activeRate > 0 ? catalogUsd * activeRate : 0;

  const saleAmountBs = parseDecimal(saleAmountBsInput);
  const paidBs = paidBsTouched || ledgerMode === 'link_existing'
    ? parseDecimal(paidBsInput)
    : saleAmountBs;
  const overpaymentBs =
    paidBs > saleAmountBs && saleAmountBs > 0
      ? Math.round((paidBs - saleAmountBs) * 100) / 100
      : 0;

  const customPriceUsd =
    parseDecimal(priceUsdInput) > 0
      ? parseDecimal(priceUsdInput)
      : saleAmountBs > 0 && activeRate > 0
        ? Math.round((saleAmountBs / activeRate) * 10000) / 10000
        : 0;
  const rawCostValue = parseDecimal(costUsdInput);
  const customCostUsd =
    costCurrency === 'BS'
      ? activeRate > 0
        ? Math.round((rawCostValue / activeRate) * 10000) / 10000
        : 0
      : rawCostValue;
  const estSaleUsd = itemMode === 'custom' ? customPriceUsd : catalogUsd;
  const estCostUsd = itemMode === 'custom' ? customCostUsd : catalogCostUsd;
  const estProfitUsd = Math.round((estSaleUsd - estCostUsd) * 10000) / 10000;
  const estMarginPct = estSaleUsd > 0 ? Math.round((estProfitUsd / estSaleUsd) * 1000) / 10 : 0;

  useEffect(() => {
    if (!open || !initialPrefill) return;
    setCreatedResult(null);
    setErrorMsg(null);
    if (initialPrefill.itemMode) setItemMode(initialPrefill.itemMode);
    if (initialPrefill.source) setSource(initialPrefill.source);
    if (initialPrefill.ledgerMode) setLedgerMode(initialPrefill.ledgerMode);
    if (initialPrefill.offLedgerMethod) setOffLedgerMethod(initialPrefill.offLedgerMethod);
    if (initialPrefill.reference !== undefined) setReference(initialPrefill.reference);
    if (initialPrefill.alternateReferences !== undefined) {
      setAlternateRefsInput(initialPrefill.alternateReferences.join(', '));
    }
    if (initialPrefill.saleAmountBs !== undefined) setSaleAmountBsInput(initialPrefill.saleAmountBs);
    if (initialPrefill.paidBs !== undefined) {
      setPaidBsInput(initialPrefill.paidBs);
      setPaidBsTouched(true);
    }
    if (initialPrefill.priceUsd !== undefined) setPriceUsdInput(initialPrefill.priceUsd);
    if (initialPrefill.bankAccountId) setBankAccountId(initialPrefill.bankAccountId);
    if (initialPrefill.note !== undefined) setNote(initialPrefill.note);
    if (initialPrefill.existingLedgerItem) {
      setSelectedLedger(initialPrefill.existingLedgerItem);
    } else if (initialPrefill.existingLedgerId && initialPrefill.reference) {
      setLedgerSearch(initialPrefill.reference);
      setSelectedLedger(null);
    } else {
      setSelectedLedger(null);
    }
    if (initialPrefill.preverifiedPabilo) {
      setPreverifiedPabilo(initialPrefill.preverifiedPabilo);
      setVerifyWithPabilo(false);
    } else {
      setPreverifiedPabilo(null);
      if (initialPrefill.verifyWithPabilo !== undefined) {
        setVerifyWithPabilo(initialPrefill.verifyWithPabilo);
      }
    }
  }, [open, initialPrefill?.key]);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    if (!bankAccountId && ledgerQuery.data?.activeAccountKey) {
      setBankAccountId(ledgerQuery.data.activeAccountKey);
    }
  }, [open, bankAccountId, ledgerQuery.data?.activeAccountKey]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedLedgerSearch(ledgerSearch.trim());
    }, 300);
    return () => window.clearTimeout(timer);
  }, [ledgerSearch]);

  // Reinicia producto y campos de jugador al cambiar de juego.
  useEffect(() => {
    setProductId('');
    setPlayerFields({});
  }, [gameId]);

  // Al cambiar de modo producto manual, evitar dejar seleccionado auto_dispatch.
  useEffect(() => {
    if (itemMode === 'custom' && deliveryChoice === 'auto_dispatch') {
      setDeliveryChoice('completed');
    }
  }, [itemMode, deliveryChoice]);

  // Mantener `paidBs` sincronizado con `saleAmountBs` mientras el usuario no lo edite manualmente.
  useEffect(() => {
    if (!paidBsTouched && ledgerMode !== 'link_existing') {
      setPaidBsInput(saleAmountBsInput);
    }
  }, [saleAmountBsInput, paidBsTouched, ledgerMode]);

  // Búsqueda automática por correo o teléfono con debounce.
  useEffect(() => {
    const q = userQuery.trim();
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q);
    const digits = q.replace(/\D/g, '');
    const isPhone = !q.includes('@') && digits.length >= 10;

    if (!isEmail && !isPhone) {
      setLookupResult(null);
      setLookingUp(false);
      return;
    }

    let cancelled = false;
    setLookingUp(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await lookupAdminPaymentCustomer(
          isEmail ? { email: q } : { phone: q }
        );
        if (!cancelled) setLookupResult(res);
      } catch {
        if (!cancelled) setLookupResult(null);
      } finally {
        if (!cancelled) setLookingUp(false);
      }
    }, 450);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [userQuery]);

  const effectiveFields = useMemo(() => {
    if (!selectedGame) return [];
    if (selectedProduct?.requiresDeliveryEmail === false) return [];
    const base = selectedGame.playerFields ?? [];
    if (selectedProduct?.requiresDeliveryEmail === true) {
      return [
        {
          key: 'deliveryEmail',
          label: 'Correo destino',
          placeholder: 'cliente@correo.com',
          type: 'email' as const,
          required: true,
        },
      ];
    }
    return base;
  }, [selectedGame, selectedProduct]);

  const resetForm = () => {
    setItemMode('catalog');
    setUserQuery('');
    setCustomerPhone('');
    setCustomerName('');
    setLookupResult(null);
    setGameId('');
    setProductId('');
    setQuantity('1');
    setPlayerFields({});
    setCustomGameName('');
    setCustomGameId('');
    setCustomProductName('');
    setTargetPayload('');
    setPriceUsdInput('');
    setCostUsdInput('');
    setCostCurrency('USD');
    setSource('whatsapp');
    setLedgerMode('create_new');
    setOffLedgerMethod('binance_pay');
    setLedgerSearch('');
    setSelectedLedger(null);
    setSaleAmountBsInput('');
    setPaidBsInput('');
    setPaidBsTouched(false);
    setMarkOverpaymentAsPendingRefund(false);
    setReference('');
    setAlternateRefsInput('');
    setVerifyWithPabilo(true);
    setPreverifiedPabilo(null);
    setDeliveryChoice('completed');
    setNote('');
    setErrorMsg(null);
    setCreatedResult(null);
  };

  const handleClose = () => {
    if (createMutation.isPending) return;
    if (createdResult) {
      resetForm();
    }
    onClose();
  };

  const handleSelectLedger = (item: LinkableBankLedgerItem) => {
    setSelectedLedger(item);
    setPaidBsInput(item.amountBs.toFixed(2));
    setPaidBsTouched(true);
    if (item.reference) setReference(item.reference);
    if (item.accountKey) setBankAccountId(item.accountKey);
    if (!saleAmountBsInput.trim()) {
      setSaleAmountBsInput(item.amountBs.toFixed(2));
    }
    setErrorMsg(null);
  };

  const handleSaleBsChange = (val: string) => {
    setSaleAmountBsInput(val);
    if (itemMode === 'custom' && activeRate > 0) {
      const bs = parseDecimal(val);
      setPriceUsdInput(bs > 0 ? (bs / activeRate).toFixed(2) : '');
    }
  };

  const handlePriceUsdChange = (val: string) => {
    setPriceUsdInput(val);
    if (itemMode === 'custom' && activeRate > 0) {
      const usd = parseDecimal(val);
      const nextBs = usd > 0 ? (usd * activeRate).toFixed(2) : '';
      setSaleAmountBsInput(nextBs);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (itemMode === 'catalog') {
      if (!gameId) {
        setErrorMsg('Selecciona un juego o servicio.');
        return;
      }
      if (!productId) {
        setErrorMsg('Selecciona un paquete.');
        return;
      }
    } else {
      if (!customGameName.trim()) {
        setErrorMsg('Indica el servicio o juego (ej. TikTok).');
        return;
      }
      if (!customProductName.trim()) {
        setErrorMsg('Indica el nombre del producto (ej. 1400 Monedas).');
        return;
      }
      if (costUsdInput.trim() && Number.isNaN(parseDecimal(costUsdInput))) {
        setErrorMsg('Ingresa un costo en USD válido.');
        return;
      }
    }

    if (saleAmountBs <= 0) {
      setErrorMsg('Ingresa un precio de venta en Bs mayor a 0.');
      return;
    }

    if (ledgerMode === 'link_existing' && !selectedLedger) {
      setErrorMsg('Selecciona el ingreso existente de Caja Bs que deseas vincular.');
      return;
    }

    if (ledgerMode !== 'none' && paidBs <= 0) {
      setErrorMsg('Ingresa el monto pagado en Bs mayor a 0.');
      return;
    }

    const allowLetters = ledgerMode === 'none';
    const rawRef = reference.trim();
    const cleanedRef = allowLetters
      ? rawRef.toUpperCase().replace(/[^A-Z0-9]/g, '')
      : rawRef.replace(/\D/g, '');
    if (ledgerMode !== 'none' && cleanedRef.length < 4) {
      setErrorMsg('Ingresa al menos 4 dígitos de la referencia bancaria.');
      return;
    }
    if (ledgerMode === 'none' && rawRef && cleanedRef.length < 4) {
      setErrorMsg('La referencia debe tener al menos 4 caracteres o quedar vacía.');
      return;
    }

    const alternateReferences = parseAlternateRefs(alternateRefsInput);
    const trimmedUserQuery = userQuery.trim();
    const queryPhoneDigits = trimmedUserQuery.replace(/\D/g, '');
    const resolvedPhone =
      customerPhone.trim() && !customerPhone.includes('@')
        ? customerPhone.trim()
        : trimmedUserQuery && !trimmedUserQuery.includes('@') && queryPhoneDigits.length >= 10
          ? trimmedUserQuery
          : null;

    const initialStatus: ManualInitialStatus | null =
      deliveryChoice === 'completed'
        ? 'completed'
        : deliveryChoice === 'awaiting_manual'
          ? 'awaiting_manual'
          : null;
    const dispatchMode: ManualDispatchMode =
      deliveryChoice === 'auto_dispatch' ? 'auto_dispatch' : 'mark_completed_only';

    const offMeta = OFF_LEDGER_METHOD_META[offLedgerMethod];

    try {
      const res = await createMutation.mutateAsync({
        itemMode,
        userQuery: trimmedUserQuery || null,
        customerName: customerName.trim() || null,
        customerPhone: resolvedPhone,
        ...(itemMode === 'catalog'
          ? {
              gameId,
              productId,
              playerFields,
              quantity: parsedQty,
            }
          : {
              customGameId: customGameId.trim() || null,
              customGameName: customGameName.trim(),
              customProductName: customProductName.trim(),
              targetPayload: targetPayload.trim() || null,
              quantity: 1,
              priceUsd: customPriceUsd > 0 ? customPriceUsd : null,
              costUsd: customCostUsd,
            }),
        saleAmountBs,
        paidBs: ledgerMode === 'link_existing' && selectedLedger ? selectedLedger.amountBs : paidBs,
        amountBs: ledgerMode === 'link_existing' && selectedLedger ? selectedLedger.amountBs : paidBs,
        markOverpaymentAsPendingRefund: overpaymentBs > 0 && markOverpaymentAsPendingRefund,
        source,
        ledgerMode,
        existingLedgerId: ledgerMode === 'link_existing' ? selectedLedger?.id ?? null : null,
        paymentMethod: ledgerMode === 'none' ? offMeta.method : 'pagomovil_bdv',
        paymentLabel: ledgerMode === 'none' ? offMeta.label : null,
        reference: cleanedRef || null,
        alternateReferences,
        bankAccountId: ledgerMode === 'none' ? null : bankAccountId || null,
        verifyWithPabilo: !preverifiedPabilo && ledgerMode === 'create_new' && verifyWithPabilo,
        preverifiedPabilo:
          preverifiedPabilo &&
          (ledgerMode === 'create_new' ||
            (ledgerMode === 'none' && offMeta.method === 'binance_pay'))
            ? preverifiedPabilo
            : null,
        initialStatus,
        dispatchMode,
        note: note.trim() || null,
      });

      toast.success(
        res.initialStatus === 'completed'
          ? `Venta ${res.order.code} registrada y completada.`
          : res.initialStatus === 'awaiting_manual'
            ? `Venta ${res.order.code} creada en espera de entrega manual.`
            : `Orden ${res.order.code} creada y enviada a despacho.`
      );
      setCreatedResult(res);
      onCreated?.(res.order.id, res.order.code);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError
          ? err.message
          : 'No se pudo registrar la venta manual. Verifica los datos.'
      );
    }
  };

  return (
    <Modal
      open={open}
      onClose={handleClose}
      dismissible={!createMutation.isPending}
      size="xl"
      title={createdResult ? `Venta ${createdResult.order.code} registrada` : 'Registrar venta manual'}
      description={
        createdResult
          ? 'La orden fue guardada con auditoría, bloqueo de referencias y control contable.'
          : 'Registra ventas del día a día (WhatsApp, TikTok, productos fuera de catálogo) o contingencias sobre Caja Bs.'
      }
      footer={
        createdResult ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={resetForm}>
              Registrar otra venta
            </Button>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={handleClose}>
                Cerrar
              </Button>
              <Link
                to={ROUTES.adminOrder(createdResult.order.id)}
                onClick={handleClose}
                className="inline-flex items-center gap-1.5 rounded-xl bg-neon-red px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-neon-crimson"
              >
                Ver orden {createdResult.order.code}
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              </Link>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 text-xs text-slate-400">
              {estSaleUsd > 0 ? (
                <span className="break-words">
                  Venta: <strong className="tabular text-white">{formatUsd(estSaleUsd)}</strong>
                  {' · '}
                  Costo: <strong className="tabular text-slate-200">{formatUsd(estCostUsd)}</strong>
                  {' · '}
                  Ganancia:{' '}
                  <strong
                    className={cn(
                      'tabular',
                      estProfitUsd >= 0 ? 'text-emerald-300' : 'text-red-300'
                    )}
                  >
                    {formatUsd(estProfitUsd)}
                  </strong>
                </span>
              ) : (
                <span>Completa el producto y precio para ver la ganancia estimada.</span>
              )}
            </div>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={createMutation.isPending}
                onClick={handleClose}
              >
                Cancelar
              </Button>
              <Button
                type="submit"
                form="manual-create-order-form"
                size="sm"
                variant={
                  deliveryChoice === 'completed'
                    ? 'success'
                    : deliveryChoice === 'awaiting_manual'
                      ? 'secondary'
                      : 'primary'
                }
                loading={createMutation.isPending}
              >
                {createMutation.isPending && ledgerMode === 'create_new' && verifyWithPabilo
                  ? 'Verificando en Pabilo...'
                  : deliveryChoice === 'completed'
                    ? 'Guardar como completada'
                    : deliveryChoice === 'awaiting_manual'
                      ? 'Guardar pendiente manual'
                      : 'Crear y despachar ahora'}
              </Button>
            </div>
          </div>
        )
      }
    >
      {createdResult ? (
        <div className="space-y-4">
          <div className="flex min-w-0 items-start gap-3 rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-4">
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-semibold text-white break-words">
                {createdResult.order.gameName} · {createdResult.order.productName}
              </p>
              <p className="text-xs text-emerald-200 break-words">
                Estado:{' '}
                <strong>
                  {createdResult.initialStatus === 'completed'
                    ? 'Completada'
                    : createdResult.initialStatus === 'awaiting_manual'
                      ? 'Pendiente de entrega manual'
                      : 'Pagada / en despacho'}
                </strong>
                {' · '}
                Origen: <strong>{createdResult.source}</strong>
              </p>
            </div>
          </div>

          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
            <div className="rounded-xl border border-base-600 bg-base-900/60 p-3 text-xs">
              <p className="text-slate-400">Resumen contable</p>
              <p className="mt-1 tabular text-sm font-semibold text-white">
                Venta {formatBs(createdResult.saleAmountBs)} · {formatUsd(createdResult.priceUsd)}
              </p>
              <p className="mt-0.5 tabular text-slate-300">
                Pagado {formatBs(createdResult.paidBs)} · Costo {formatUsd(createdResult.costUsd)} · Ganancia{' '}
                <span className={createdResult.profitUsd >= 0 ? 'text-emerald-300' : 'text-red-300'}>
                  {formatUsd(createdResult.profitUsd)}
                </span>
              </p>
            </div>

            <div className="rounded-xl border border-base-600 bg-base-900/60 p-3 text-xs">
              <p className="text-slate-400">Caja Bs y candados</p>
              <p className="mt-1 font-semibold text-white break-words">
                {createdResult.bankLedgerLinked
                  ? `Vinculada a ${createdResult.linkedLedgerId} (sin duplicar)`
                  : createdResult.bankLedgerRecorded
                    ? 'Nuevo ingreso registrado en Caja Bs'
                    : createdResult.ledgerMode === 'none'
                      ? 'Sin movimiento en Caja Bs'
                      : 'No registrado en Caja Bs'}
              </p>
              <p className="mt-0.5 font-mono text-slate-300 break-words">
                Ref: {createdResult.reference || '—'}
                {createdResult.alternateReferences.length > 0
                  ? ` (+${createdResult.alternateReferences.length} alternas)`
                  : ''}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {createdResult.pabiloVerification?.verified ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-300">
                    <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden />
                    Verificado y quemado en Pabilo
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full border border-base-500 bg-base-800 px-2 py-0.5 text-[11px] font-semibold text-slate-300">
                    Sin Pabilo (manual)
                  </span>
                )}
                {createdResult.pabiloVerification?.bankReferenceId &&
                  createdResult.pabiloVerification.bankReferenceId.replace(/^0+(?=\d)/, '') !==
                    createdResult.reference && (
                    <span className="font-mono text-[11px] text-emerald-200 break-words">
                      BDV: {createdResult.pabiloVerification.bankReferenceId}
                    </span>
                  )}
              </div>
            </div>
          </div>

          {createdResult.overpaymentBs > 0 && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
              Sobrante registrado: <strong className="tabular">+{formatBs(createdResult.overpaymentBs)}</strong>
              {createdResult.pendingRefundBs
                ? ` · Marcado como vuelto / saldo a favor pendiente (${formatBs(createdResult.pendingRefundBs)}).`
                : ' · No altera las ventas ni la ganancia neta.'}
            </div>
          )}
        </div>
      ) : (
        <form id="manual-create-order-form" onSubmit={handleSubmit} className="space-y-4">
          {/* Tabs: Catálogo vs Producto manual */}
          <div className="grid grid-cols-2 gap-1 rounded-xl border border-base-600 bg-base-900/70 p-1">
            <button
              type="button"
              onClick={() => {
                setItemMode('catalog');
                setErrorMsg(null);
              }}
              className={cn(
                'min-w-0 rounded-lg px-3 py-2 text-xs font-semibold transition sm:text-sm',
                itemMode === 'catalog'
                  ? 'bg-base-700 text-white shadow'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              Producto del catálogo
            </button>
            <button
              type="button"
              onClick={() => {
                setItemMode('custom');
                setErrorMsg(null);
              }}
              className={cn(
                'min-w-0 rounded-lg px-3 py-2 text-xs font-semibold transition sm:text-sm',
                itemMode === 'custom'
                  ? 'bg-neon-red/20 text-white ring-1 ring-neon-red/50'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              Producto manual (TikTok / personalizado)
            </button>
          </div>

          {itemMode === 'catalog' ? (
            <>
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <SearchableSelect
                  label="Juego / Servicio"
                  required
                  value={gameId}
                  onChange={setGameId}
                  placeholder={gamesQuery.isLoading ? 'Cargando juegos...' : 'Buscar juego...'}
                  options={games.map((g) => ({ value: g.id, label: g.name }))}
                />
                <SearchableSelect
                  label="Paquete"
                  required
                  disabled={!gameId || productsQuery.isLoading}
                  value={productId}
                  onChange={(val) => {
                    setProductId(val);
                    const found = products.find((p) => p.id === val);
                    if (found && activeRate > 0) {
                      setSaleAmountBsInput((found.priceUsd * parsedQty * activeRate).toFixed(2));
                    }
                  }}
                  placeholder={
                    !gameId
                      ? 'Primero elige un juego'
                      : productsQuery.isLoading
                        ? 'Cargando paquetes...'
                        : 'Buscar paquete...'
                  }
                  options={products.map((p) => ({
                    value: p.id,
                    label: `${p.name} · ${formatUsd(p.priceUsd)}`,
                  }))}
                />
              </div>

              {selectedGame && effectiveFields.length > 0 && (
                <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                  {effectiveFields.map((field) => (
                    <Input
                      key={field.key}
                      label={field.label}
                      required={field.required}
                      type={
                        field.type === 'email'
                          ? 'email'
                          : field.type === 'password'
                            ? 'password'
                            : 'text'
                      }
                      value={playerFields[field.key] ?? ''}
                      onChange={(e) =>
                        setPlayerFields((prev) => ({ ...prev, [field.key]: e.target.value }))
                      }
                      placeholder={field.placeholder || ''}
                    />
                  ))}
                </div>
              )}

              <div className="grid min-w-0 gap-3 sm:grid-cols-3">
                <Input
                  label="Cantidad"
                  type="number"
                  min={1}
                  max={10}
                  value={quantity}
                  onChange={(e) => {
                    setQuantity(e.target.value);
                    const q = Math.max(1, Math.min(10, Math.trunc(Number(e.target.value) || 1)));
                    if (selectedProduct && activeRate > 0) {
                      setSaleAmountBsInput((selectedProduct.priceUsd * q * activeRate).toFixed(2));
                    }
                  }}
                />
                <div className="sm:col-span-2 flex items-end">
                  <p className="w-full rounded-xl border border-base-600 bg-base-900/60 px-3 py-2.5 text-xs text-slate-300">
                    {selectedProduct ? (
                      <>
                        Catálogo: <strong className="tabular text-white">{formatUsd(catalogUsd)}</strong>
                        {catalogBs > 0 ? ` · ${formatBs(catalogBs)}` : ''}
                        {' · '}
                        Costo: <strong className="tabular text-slate-200">{formatUsd(catalogCostUsd)}</strong>
                      </>
                    ) : (
                      'Selecciona un paquete para precargar el precio de catálogo.'
                    )}
                  </p>
                </div>
              </div>
            </>
          ) : (
            <div className="space-y-3 rounded-2xl border border-base-600 bg-base-900/40 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-300">
                  <Sparkles className="h-3.5 w-3.5 text-neon-crimson" aria-hidden />
                  Datos del producto manual
                </span>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setCustomGameName('TikTok');
                      setCustomGameId('tiktok');
                      if (!customProductName.trim()) setCustomProductName('1400 Monedas');
                    }}
                    className={cn(
                      'rounded-full border px-2.5 py-1 text-xs font-semibold transition',
                      customGameName.trim().toLowerCase() === 'tiktok'
                        ? 'border-neon-red bg-neon-red/20 text-white'
                        : 'border-base-600 bg-base-800 text-slate-300 hover:border-base-500 hover:text-white'
                    )}
                  >
                    + TikTok
                  </button>
                </div>
              </div>

              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <Input
                  label="Servicio / Juego"
                  required
                  value={customGameName}
                  onChange={(e) => setCustomGameName(e.target.value)}
                  placeholder="Ej. TikTok"
                />
                <Input
                  label="Nombre del producto"
                  required
                  value={customProductName}
                  onChange={(e) => setCustomProductName(e.target.value)}
                  placeholder="Ej. 1400 Monedas"
                />
              </div>

              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <Input
                  label="Usuario / ID destino (opc.)"
                  value={targetPayload}
                  onChange={(e) => setTargetPayload(e.target.value)}
                  placeholder="Ej. @usuario, ID o nota de entrega"
                />
                <Input
                  label="ID juego (opcional)"
                  value={customGameId}
                  onChange={(e) => setCustomGameId(e.target.value)}
                  placeholder="Auto (reutiliza catálogo o manual-...)"
                />
              </div>

              <div className="grid min-w-0 gap-3 sm:grid-cols-3">
                <Input
                  label="Precio venta USD"
                  value={priceUsdInput}
                  onChange={(e) => handlePriceUsdChange(e.target.value)}
                  placeholder="0.00"
                  inputMode="decimal"
                  hint={activeRate > 0 ? `Tasa ref: ${activeRate.toFixed(2)} Bs/$` : undefined}
                />
                <Input
                  label={
                    <span className="flex w-full items-center justify-between gap-2">
                      <span>Costo real ({costCurrency})</span>
                      <span className="inline-flex rounded-md border border-base-600 bg-base-900 p-0.5 text-[10px] font-bold">
                        <button
                          type="button"
                          onClick={() => {
                            if (costCurrency === 'USD') return;
                            const num = parseDecimal(costUsdInput);
                            setCostUsdInput(num > 0 && activeRate > 0 ? (num / activeRate).toFixed(2) : '');
                            setCostCurrency('USD');
                          }}
                          className={cn(
                            'rounded px-1.5 py-0.5 transition',
                            costCurrency === 'USD'
                              ? 'bg-base-700 text-white'
                              : 'text-slate-400 hover:text-white'
                          )}
                        >
                          USD
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (costCurrency === 'BS') return;
                            const num = parseDecimal(costUsdInput);
                            setCostUsdInput(num > 0 && activeRate > 0 ? (num * activeRate).toFixed(2) : '');
                            setCostCurrency('BS');
                          }}
                          className={cn(
                            'rounded px-1.5 py-0.5 transition',
                            costCurrency === 'BS'
                              ? 'bg-base-700 text-white'
                              : 'text-slate-400 hover:text-white'
                          )}
                        >
                          BS
                        </button>
                      </span>
                    </span>
                  }
                  required
                  value={costUsdInput}
                  onChange={(e) => setCostUsdInput(e.target.value)}
                  placeholder="0.00"
                  inputMode="decimal"
                  hint={
                    costCurrency === 'BS' && rawCostValue > 0 && activeRate > 0
                      ? `≈ ${formatUsd(customCostUsd)} USD`
                      : 'Lo que te costó el proveedor'
                  }
                />
                <div className="flex flex-col justify-center rounded-xl border border-base-600 bg-base-800/80 px-3 py-2">
                  <span className="text-[11px] uppercase tracking-wide text-slate-400">
                    Ganancia estimada
                  </span>
                  <span
                    className={cn(
                      'tabular text-sm font-bold',
                      estProfitUsd >= 0 ? 'text-emerald-300' : 'text-red-300'
                    )}
                  >
                    {formatUsd(estProfitUsd)}
                    {estSaleUsd > 0 ? (
                      <span className="ml-1.5 text-xs font-normal text-slate-400">
                        ({estMarginPct.toFixed(1)}%)
                      </span>
                    ) : null}
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* Cliente */}
          <div className="grid min-w-0 gap-3 sm:grid-cols-3">
            <div className="min-w-0">
              <Input
                label="Usuario / Correo / Teléfono"
                value={userQuery}
                onChange={(e) => setUserQuery(e.target.value)}
                placeholder="UID, correo o 0412..."
                hint="Opcional · busca cuenta web"
              />
              {lookingUp && (
                <p className="mt-1 flex items-center gap-1 text-xs text-slate-400">
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  Buscando cuenta...
                </p>
              )}
              {!lookingUp && lookupResult?.found && lookupResult.user && (
                <p className="mt-1 flex items-center gap-1 text-xs text-emerald-300">
                  <UserCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span className="truncate">
                    {lookupResult.user.displayName || lookupResult.user.email}
                  </span>
                </p>
              )}
            </div>
            <Input
              label="Teléfono cliente (opc.)"
              value={customerPhone}
              onChange={(e) => setCustomerPhone(e.target.value)}
              placeholder="Ej. 04121234567"
            />
            <Input
              label="Nombre cliente (opc.)"
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              placeholder="Ej. Carlos Pérez"
            />
          </div>

          {/* Pago y Caja Bs */}
          <div className="space-y-3 rounded-2xl border border-base-600 bg-base-900/40 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-300">
                Pago y Caja Bs
              </p>
              <div className="w-full sm:w-44">
                <Select
                  value={source}
                  onChange={(e) => setSource(e.target.value as ManualOrderSource)}
                  options={SOURCE_OPTIONS}
                />
              </div>
            </div>

            <div className="grid gap-2 sm:grid-cols-3">
              <button
                type="button"
                onClick={() => {
                  setLedgerMode('create_new');
                  setSelectedLedger(null);
                  setErrorMsg(null);
                }}
                className={cn(
                  'min-w-0 rounded-xl border p-2.5 text-left transition',
                  ledgerMode === 'create_new'
                    ? 'border-emerald-500 bg-emerald-500/15 text-white'
                    : 'border-base-600 bg-base-900/60 text-slate-300 hover:border-base-500'
                )}
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <PlusCircle className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden />
                  <span className="min-w-0 break-words">Crear ingreso nuevo</span>
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Suma el monto pagado a Caja Bs.
                </p>
              </button>

              <button
                type="button"
                onClick={() => {
                  setLedgerMode('link_existing');
                  setErrorMsg(null);
                }}
                className={cn(
                  'min-w-0 rounded-xl border p-2.5 text-left transition',
                  ledgerMode === 'link_existing'
                    ? 'border-sky-400 bg-sky-500/15 text-white'
                    : 'border-base-600 bg-base-900/60 text-slate-300 hover:border-base-500'
                )}
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <Link2 className="h-3.5 w-3.5 shrink-0 text-sky-300" aria-hidden />
                  <span className="min-w-0 break-words">Vincular existente</span>
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Pabilo / abono sin orden final.
                </p>
              </button>

              <button
                type="button"
                onClick={() => {
                  setLedgerMode('none');
                  setSelectedLedger(null);
                  setErrorMsg(null);
                }}
                className={cn(
                  'min-w-0 rounded-xl border p-2.5 text-left transition',
                  ledgerMode === 'none'
                    ? 'border-amber-400 bg-amber-500/15 text-white'
                    : 'border-base-600 bg-base-900/60 text-slate-300 hover:border-base-500'
                )}
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <Wallet className="h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden />
                  <span className="min-w-0 break-words">Sin Caja Bs</span>
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Binance / Zinli / saldo / otro.
                </p>
              </button>
            </div>

            {preverifiedPabilo &&
              (ledgerMode === 'create_new' ||
                (ledgerMode === 'none' && offLedgerMethod === 'binance_pay')) && (
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-2 rounded-xl border border-emerald-500/50 bg-emerald-500/15 p-3">
                  <div className="min-w-0 space-y-0.5">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-emerald-200">
                      <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
                      <span className="min-w-0 break-words">
                        Ya verificado en Pabilo (no se volverá a consultar)
                      </span>
                    </p>
                    <p className="break-all font-mono text-[11px] text-emerald-100/85">
                      {preverifiedPabilo.bankReferenceId
                        ? `Ref bancaria: ${preverifiedPabilo.bankReferenceId}`
                        : ''}
                      {preverifiedPabilo.bankReferenceId && preverifiedPabilo.pabiloPaymentId
                        ? ' · '
                        : ''}
                      {preverifiedPabilo.pabiloPaymentId
                        ? `ID Pabilo: ${preverifiedPabilo.pabiloPaymentId}`
                        : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setPreverifiedPabilo(null);
                      setVerifyWithPabilo(true);
                    }}
                    className="rounded-lg border border-emerald-400/40 bg-emerald-950/50 px-2 py-1 text-[11px] font-semibold text-emerald-100 transition hover:bg-emerald-900/60"
                  >
                    Quitar
                  </button>
                </div>
              )}

            {ledgerMode === 'create_new' && !preverifiedPabilo && (
              <div
                className={cn(
                  'rounded-xl border p-3 transition',
                  verifyWithPabilo
                    ? 'border-emerald-500/50 bg-emerald-500/10'
                    : 'border-base-600 bg-base-900/60'
                )}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-white">
                      <ShieldCheck
                        className={cn(
                          'h-4 w-4 shrink-0',
                          verifyWithPabilo ? 'text-emerald-400' : 'text-slate-400'
                        )}
                        aria-hidden
                      />
                      <span className="min-w-0 break-words">Verificar y quemar en Pabilo</span>
                    </p>
                    <p className="break-words text-[11px] text-slate-300">
                      {verifyWithPabilo
                        ? 'Valida el pago en BDV con Pabilo, lo quema y bloquea automáticamente la referencia completa del banco.'
                        : 'Registro directo sin Pabilo (usar solo si ya se verificó/quemó manualmente o si BDV está caído).'}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={verifyWithPabilo}
                    aria-label="Verificar y quemar en Pabilo"
                    onClick={() => {
                      setVerifyWithPabilo((prev) => !prev);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    className={cn(
                      'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition',
                      verifyWithPabilo
                        ? 'border-emerald-400 bg-emerald-500'
                        : 'border-base-500 bg-base-700'
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-4 w-4 transform rounded-full bg-white shadow transition',
                        verifyWithPabilo ? 'translate-x-6' : 'translate-x-1'
                      )}
                    />
                  </button>
                </div>
              </div>
            )}

            {ledgerMode === 'link_existing' && (
              <div className="space-y-2 rounded-xl border border-sky-500/30 bg-sky-500/5 p-3">
                {selectedLedger ? (
                  <div className="flex min-w-0 items-start justify-between gap-2">
                    <div className="min-w-0 text-xs">
                      <p className="font-semibold text-sky-200 break-words">
                        Ingreso vinculado: <span className="font-mono">{selectedLedger.reference || selectedLedger.id}</span>
                      </p>
                      <p className="mt-0.5 tabular text-slate-300 break-words">
                        {formatBs(selectedLedger.amountBs)} · {selectedLedger.accountLabel}
                        {selectedLedger.orderId ? ` · Previo: ${selectedLedger.orderId}` : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedLedger(null);
                        setPaidBsTouched(false);
                      }}
                      className="rounded-lg p-1 text-slate-400 hover:bg-base-700 hover:text-white"
                      aria-label="Quitar ingreso seleccionado"
                    >
                      <X className="h-4 w-4" aria-hidden />
                    </button>
                  </div>
                ) : (
                  <>
                    <Input
                      placeholder="Buscar por referencia, ID cmp_ o nota..."
                      value={ledgerSearch}
                      onChange={(e) => setLedgerSearch(e.target.value)}
                      leftIcon={<Search className="h-4 w-4" aria-hidden />}
                    />
                    <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
                      {linkableQuery.isLoading ? (
                        <p className="flex items-center gap-1.5 py-2 text-xs text-slate-400">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                          Cargando ingresos disponibles...
                        </p>
                      ) : (linkableQuery.data?.items ?? []).length === 0 ? (
                        <p className="py-2 text-xs text-slate-400">
                          No hay ingresos sin orden final que coincidan con la búsqueda.
                        </p>
                      ) : (
                        (linkableQuery.data?.items ?? []).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => handleSelectLedger(item)}
                            className="flex w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-base-600 bg-base-800/80 px-2.5 py-2 text-left text-xs transition hover:border-sky-400/70"
                          >
                            <div className="min-w-0">
                              <p className="truncate font-mono font-semibold text-white">
                                Ref {item.reference || '—'}{' '}
                                <span className="font-sans font-normal text-slate-400">
                                  ({item.orderId || 'sin orden'})
                                </span>
                              </p>
                              <p className="truncate text-[11px] text-slate-400">
                                {item.accountLabel} · {formatDateTime(item.createdAt as never)}
                              </p>
                            </div>
                            <span className="shrink-0 tabular font-semibold text-sky-300">
                              {formatBs(item.amountBs)}
                            </span>
                          </button>
                        ))
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            {ledgerMode === 'none' && (
              <Select
                label="Método fuera de Caja Bs"
                value={offLedgerMethod}
                onChange={(e) => setOffLedgerMethod(e.target.value as OffLedgerMethodOption)}
                options={[
                  { value: 'binance_pay', label: 'Binance Pay (USDT)' },
                  { value: 'zinli', label: 'Zinli' },
                  { value: 'wallet', label: 'Saldo a favor (RefillCoins)' },
                  { value: 'other', label: 'Otro método externo' },
                ]}
              />
            )}

            {ledgerMode !== 'none' && (
              <Select
                label="Cuenta Bs"
                value={bankAccountId}
                onChange={(e) => setBankAccountId(e.target.value)}
                disabled={ledgerMode === 'link_existing' && Boolean(selectedLedger)}
                placeholder="Cuenta activa por defecto"
                options={accounts.map((acc) => ({
                  value: acc.accountKey,
                  label: acc.isActive ? `${acc.label} (Activa)` : acc.label,
                }))}
              />
            )}

            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
              <Input
                label="Precio de venta (Bs)"
                required
                value={saleAmountBsInput}
                onChange={(e) => handleSaleBsChange(e.target.value)}
                placeholder="0,00"
                inputMode="decimal"
                hint="Monto real de la venta (usado en reportes)"
              />
              <Input
                label="Monto pagado por cliente (Bs)"
                required={ledgerMode !== 'none'}
                disabled={ledgerMode === 'link_existing' && Boolean(selectedLedger)}
                value={paidBsTouched || ledgerMode === 'link_existing' ? paidBsInput : saleAmountBsInput}
                onChange={(e) => {
                  setPaidBsTouched(true);
                  setPaidBsInput(e.target.value);
                }}
                placeholder="0,00"
                inputMode="decimal"
                hint={
                  ledgerMode === 'create_new'
                    ? 'Se registra en Caja Bs para cuadrar con banco'
                    : ledgerMode === 'link_existing'
                      ? 'Tomado del ingreso vinculado'
                      : 'Informativo si pagó por fuera'
                }
              />
            </div>

            {overpaymentBs > 0 && (
              <div className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                <div className="flex min-w-0 items-center gap-2 font-semibold">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" aria-hidden />
                  <span className="min-w-0 break-words tabular">
                    Sobrante calculado: +{formatBs(overpaymentBs)}
                  </span>
                </div>
                <p className="text-[11px] text-amber-200/85">
                  Las ventas y la ganancia neta solo sumarán {formatBs(saleAmountBs)}.
                </p>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-amber-100">
                  <input
                    type="checkbox"
                    checked={markOverpaymentAsPendingRefund}
                    onChange={(e) => setMarkOverpaymentAsPendingRefund(e.target.checked)}
                    className="h-4 w-4 rounded border-amber-400/60 bg-base-900 accent-amber-400"
                  />
                  <span>Marcar como vuelto / saldo a favor pendiente</span>
                </label>
              </div>
            )}

            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
              <Input
                label={ledgerMode === 'none' ? 'Referencia / ID orden (opc.)' : 'Referencia principal'}
                required={ledgerMode !== 'none'}
                value={reference}
                onChange={(e) => {
                  setReference(e.target.value);
                  if (preverifiedPabilo) {
                    setPreverifiedPabilo(null);
                    setVerifyWithPabilo(true);
                  }
                  if (errorMsg) setErrorMsg(null);
                }}
                placeholder={ledgerMode === 'none' ? 'Ej. ID Binance o vacío' : 'Ej. 008519223433'}
                className="font-mono"
              />
              <Input
                label={
                  <span className="inline-flex items-center gap-1">
                    Referencias alternas (opc.)
                    <span
                      title="Ej. ref BDV 13 dígitos y ref cliente 12 dígitos, separadas por coma"
                      className="cursor-help text-slate-400"
                    >
                      <HelpCircle className="h-3.5 w-3.5" aria-hidden />
                    </span>
                  </span>
                }
                value={alternateRefsInput}
                onChange={(e) => setAlternateRefsInput(e.target.value)}
                placeholder="Ej. 0123456789012, 12345678"
                hint="Ej. ref BDV 13 dígitos y ref cliente 12 dígitos, separadas por coma."
                className="font-mono"
              />
            </div>
          </div>

          {/* Estado inicial */}
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-300">
              Estado inicial
            </p>
            <div
              className={cn(
                'grid gap-2',
                itemMode === 'catalog' ? 'sm:grid-cols-3' : 'sm:grid-cols-2'
              )}
            >
              <button
                type="button"
                onClick={() => setDeliveryChoice('completed')}
                className={cn(
                  'min-w-0 rounded-xl border p-3 text-left transition',
                  deliveryChoice === 'completed'
                    ? 'border-emerald-500 bg-emerald-500/15 text-white'
                    : 'border-base-600 bg-base-900/60 text-slate-300 hover:border-base-500'
                )}
              >
                <div className="flex items-center gap-2 text-xs font-semibold sm:text-sm">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
                  <span className="min-w-0 break-words">Completada</span>
                </div>
                <p className="mt-1 break-words text-[11px] text-slate-400">
                  Ya entregada manual. Suma a ventas y bloquea refs.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setDeliveryChoice('awaiting_manual')}
                className={cn(
                  'min-w-0 rounded-xl border p-3 text-left transition',
                  deliveryChoice === 'awaiting_manual'
                    ? 'border-amber-400 bg-amber-500/15 text-white'
                    : 'border-base-600 bg-base-900/60 text-slate-300 hover:border-base-500'
                )}
              >
                <div className="flex items-center gap-2 text-xs font-semibold sm:text-sm">
                  <Clock className="h-4 w-4 shrink-0 text-amber-300" aria-hidden />
                  <span className="min-w-0 break-words">Pendiente manual</span>
                </div>
                <p className="mt-1 break-words text-[11px] text-slate-400">
                  No despacha ni suma a stats hasta completarla.
                </p>
              </button>

              {itemMode === 'catalog' && (
                <button
                  type="button"
                  onClick={() => setDeliveryChoice('auto_dispatch')}
                  className={cn(
                    'min-w-0 rounded-xl border p-3 text-left transition',
                    deliveryChoice === 'auto_dispatch'
                      ? 'border-neon-red bg-neon-red/15 text-white'
                      : 'border-base-600 bg-base-900/60 text-slate-300 hover:border-base-500'
                  )}
                >
                  <div className="flex items-center gap-2 text-xs font-semibold sm:text-sm">
                    <Send className="h-4 w-4 shrink-0 text-neon-crimson" aria-hidden />
                    <span className="min-w-0 break-words">Despachar ahora</span>
                  </div>
                  <p className="mt-1 break-words text-[11px] text-slate-400">
                    Flujo de contingencia: envía al proveedor.
                  </p>
                </button>
              )}
            </div>
          </div>

          <Textarea
            label="Nota interna (opcional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Ej. Venta TikTok cerrada por WhatsApp sobre abono previo."
            rows={2}
          />

          {errorMsg && (
            <div className="flex min-w-0 items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-300" aria-hidden />
              <span className="min-w-0 break-words">{errorMsg}</span>
            </div>
          )}
        </form>
      )}
    </Modal>
  );
}
