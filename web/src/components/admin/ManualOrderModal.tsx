/**
 * Modal móvil-friendly para crear una orden manual de contingencia desde Admin,
 * quemar la referencia en `paymentRefs` y registrar en `Caja Bs`.
 */
import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Loader2, Send, ShieldAlert, UserCheck } from 'lucide-react';
import toast from 'react-hot-toast';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Input, Select, Textarea } from '@/components/ui/Field';
import { SearchableSelect } from '@/components/ui/SearchableSelect';
import { ApiError } from '@/lib/api';
import { formatBs, formatUsd } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useConfig } from '@/providers/ConfigProvider';
import {
  lookupAdminPaymentCustomer,
  useAdminBankLedger,
  useAdminGames,
  useAdminProducts,
  useManualCreateOrder,
  type LookupAdminCustomerResponse,
  type ManualDispatchMode,
} from '@/hooks/useAdmin';

function parseBsAmount(raw: string): number {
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
  return Number.isFinite(num) && num > 0 ? num : 0;
}

interface ManualOrderModalProps {
  open: boolean;
  onClose: () => void;
  onCreated?: (orderId: string, orderCode: string) => void;
}

export function ManualOrderModal({ open, onClose, onCreated }: ManualOrderModalProps) {
  const { config } = useConfig();
  const activeRate = Number(config?.rate ?? 0);

  const gamesQuery = useAdminGames();
  const ledgerQuery = useAdminBankLedger({});
  const createMutation = useManualCreateOrder();

  const [userQuery, setUserQuery] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupResult, setLookupResult] = useState<LookupAdminCustomerResponse | null>(null);

  const [gameId, setGameId] = useState('');
  const [productId, setProductId] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [playerFields, setPlayerFields] = useState<Record<string, string>>({});

  const [bankAccountId, setBankAccountId] = useState('');
  const [amountBs, setAmountBs] = useState('');
  const [reference, setReference] = useState('');
  const [dispatchMode, setDispatchMode] = useState<ManualDispatchMode>('mark_completed_only');
  const [note, setNote] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const productsQuery = useAdminProducts(gameId || undefined);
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
  const suggestedUsd = selectedProduct ? selectedProduct.priceUsd * parsedQty : 0;
  const suggestedBs = suggestedUsd > 0 && activeRate > 0 ? suggestedUsd * activeRate : 0;

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    if (!bankAccountId && ledgerQuery.data?.activeAccountKey) {
      setBankAccountId(ledgerQuery.data.activeAccountKey);
    }
  }, [open, bankAccountId, ledgerQuery.data?.activeAccountKey]);

  // Reinicia producto y campos de jugador al cambiar de juego.
  useEffect(() => {
    setProductId('');
    setPlayerFields({});
  }, [gameId]);

  // Precarga monto sugerido en Bs si el campo está vacío o cambia de paquete.
  useEffect(() => {
    if (suggestedBs > 0 && !amountBs.trim()) {
      setAmountBs(suggestedBs.toFixed(2));
    }
  }, [suggestedBs]);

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
    setUserQuery('');
    setCustomerName('');
    setLookupResult(null);
    setGameId('');
    setProductId('');
    setQuantity('1');
    setPlayerFields({});
    setAmountBs('');
    setReference('');
    setDispatchMode('mark_completed_only');
    setNote('');
    setErrorMsg(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!gameId) {
      setErrorMsg('Selecciona un juego o servicio.');
      return;
    }
    if (!productId) {
      setErrorMsg('Selecciona un paquete.');
      return;
    }
    const digits = reference.replace(/\D/g, '');
    if (digits.length < 4) {
      setErrorMsg('Ingresa al menos 4 dígitos de la referencia bancaria.');
      return;
    }
    const parsedAmount = parseBsAmount(amountBs);
    if (parsedAmount <= 0) {
      setErrorMsg('Ingresa un monto en Bs válido mayor a 0.');
      return;
    }

    try {
      const res = await createMutation.mutateAsync({
        userQuery: userQuery.trim() || null,
        customerName: customerName.trim() || null,
        customerPhone:
          userQuery.trim() && !userQuery.includes('@') && userQuery.replace(/\D/g, '').length >= 10
            ? userQuery.trim()
            : null,
        gameId,
        productId,
        playerFields,
        quantity: parsedQty,
        reference: digits,
        amountBs: parsedAmount,
        bankAccountId: bankAccountId || null,
        dispatchMode,
        note: note.trim() || null,
      });
      toast.success(
        dispatchMode === 'mark_completed_only'
          ? `Orden ${res.order.code} creada, completada y ref ${res.reference} quemada.`
          : `Orden ${res.order.code} creada y enviada a despacho.`
      );
      const createdId = res.order.id;
      const createdCode = res.order.code;
      resetForm();
      onCreated?.(createdId, createdCode);
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError
          ? err.message
          : 'No se pudo crear la orden manual. Verifica los datos.'
      );
    }
  };

  return (
    <Modal
      open={open}
      onClose={createMutation.isPending ? () => undefined : onClose}
      dismissible={!createMutation.isPending}
      size="lg"
      title="Crear orden manual (Contingencia)"
      description="Crea una orden contra el catálogo real, quema la referencia en paymentRefs y registra el ingreso en Caja Bs."
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-slate-400">
            {selectedProduct ? (
              <>
                Catálogo: <strong className="text-white tabular">{formatUsd(suggestedUsd)}</strong>
                {suggestedBs > 0 ? ` · ${formatBs(suggestedBs)}` : ''}
              </>
            ) : (
              'Selecciona un paquete para ver el precio de catálogo.'
            )}
          </p>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={createMutation.isPending}
              onClick={onClose}
            >
              Cancelar
            </Button>
            <Button
              type="submit"
              form="manual-create-order-form"
              size="sm"
              variant={dispatchMode === 'mark_completed_only' ? 'success' : 'primary'}
              loading={createMutation.isPending}
            >
              {dispatchMode === 'mark_completed_only'
                ? 'Crear, completar y quemar ref'
                : 'Crear y despachar ahora'}
            </Button>
          </div>
        </div>
      }
    >
      <form id="manual-create-order-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <Input
              label="Usuario / Correo / Teléfono (opc.)"
              value={userQuery}
              onChange={(e) => setUserQuery(e.target.value)}
              placeholder="UID, correo o 0412..."
              hint="Déjalo vacío para cliente invitado"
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
                  Vinculado a {lookupResult.user.displayName || lookupResult.user.email}
                </span>
              </p>
            )}
          </div>
          <Input
            label="Nombre cliente (opc.)"
            value={customerName}
            onChange={(e) => setCustomerName(e.target.value)}
            placeholder="Ej. Carlos Pérez"
          />
        </div>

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
                setAmountBs((found.priceUsd * parsedQty * activeRate).toFixed(2));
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
                type={field.type === 'email' ? 'email' : field.type === 'password' ? 'password' : 'text'}
                value={playerFields[field.key] ?? ''}
                onChange={(e) =>
                  setPlayerFields((prev) => ({ ...prev, [field.key]: e.target.value }))
                }
                placeholder={field.placeholder || ''}
              />
            ))}
          </div>
        )}

        {selectedGame && effectiveFields.length === 0 && (
          <p className="rounded-xl border border-base-600 bg-base-900/60 px-3 py-2 text-xs text-slate-400">
            Este producto no requiere ID de jugador.
          </p>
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
                setAmountBs((selectedProduct.priceUsd * q * activeRate).toFixed(2));
              }
            }}
          />
          <Input
            label="Monto Bs recibido"
            required
            value={amountBs}
            onChange={(e) => setAmountBs(e.target.value)}
            placeholder="0,00"
            inputMode="decimal"
          />
          <Input
            label="Referencia Pago Móvil"
            required
            value={reference}
            onChange={(e) => {
              setReference(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
            placeholder="Ej. 008519223433"
            className="font-mono"
          />
        </div>

        <Select
          label="Cuenta Bs donde ingresó el pago"
          value={bankAccountId}
          onChange={(e) => setBankAccountId(e.target.value)}
          placeholder="Cuenta activa por defecto"
          options={accounts.map((acc) => ({
            value: acc.accountKey,
            label: acc.isActive ? `${acc.label} (Activa)` : acc.label,
          }))}
        />

        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-300">
            Modo de entrega
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setDispatchMode('mark_completed_only')}
              className={cn(
                'min-w-0 rounded-xl border p-3 text-left transition',
                dispatchMode === 'mark_completed_only'
                  ? 'border-emerald-500 bg-emerald-500/15 text-white'
                  : 'border-base-600 bg-base-900/60 text-slate-300 hover:border-base-500'
              )}
            >
              <div className="flex items-center gap-2 text-sm font-semibold">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
                <span className="min-w-0 break-words">Ya entregada por fuera</span>
              </div>
              <p className="mt-1 break-words text-xs text-slate-400">
                Solo completa, quema ref y suma a Caja Bs. No llama al proveedor.
              </p>
            </button>

            <button
              type="button"
              onClick={() => setDispatchMode('auto_dispatch')}
              className={cn(
                'min-w-0 rounded-xl border p-3 text-left transition',
                dispatchMode === 'auto_dispatch'
                  ? 'border-neon-red bg-neon-red/15 text-white'
                  : 'border-base-600 bg-base-900/60 text-slate-300 hover:border-base-500'
              )}
            >
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Send className="h-4 w-4 shrink-0 text-neon-crimson" aria-hidden />
                <span className="min-w-0 break-words">Despachar ahora</span>
              </div>
              <p className="mt-1 break-words text-xs text-slate-400">
                Envía la recarga por Central One o la deja en cola manual.
              </p>
            </button>
          </div>
        </div>

        <Textarea
          label="Nota interna (opcional)"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Ej. Cliente atendido por WhatsApp mientras Pabilo estuvo caído."
          rows={2}
        />

        {errorMsg && (
          <div className="flex min-w-0 items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-300" aria-hidden />
            <span className="min-w-0 break-words">{errorMsg}</span>
          </div>
        )}
      </form>
    </Modal>
  );
}
