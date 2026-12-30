/**
 * Modal para rescatar y aprobar manualmente una orden existente (incluyendo
 * `awaiting_payment`, `payment_rejected`, `expired` y `cancelled`).
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Send, ShieldAlert } from 'lucide-react';
import toast from 'react-hot-toast';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Input, Select, Textarea } from '@/components/ui/Field';
import { ApiError } from '@/lib/api';
import { formatBs } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  useAdminBankLedger,
  useManualApproveOrder,
  type ManualDispatchMode,
} from '@/hooks/useAdmin';
import type { Order } from '@/types/models';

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

interface ManualApproveModalProps {
  open: boolean;
  onClose: () => void;
  order: Order;
  onSuccess?: () => void;
}

export function ManualApproveModal({ open, onClose, order, onSuccess }: ManualApproveModalProps) {
  const ledgerQuery = useAdminBankLedger({});
  const approveMutation = useManualApproveOrder();

  const [reference, setReference] = useState('');
  const [amountBs, setAmountBs] = useState('');
  const [bankAccountId, setBankAccountId] = useState('');
  const [dispatchMode, setDispatchMode] = useState<ManualDispatchMode>('mark_completed_only');
  const [note, setNote] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const accounts = ledgerQuery.data?.accounts ?? [];
  const isRescuedState = order.status === 'expired' || order.status === 'cancelled';

  useEffect(() => {
    if (!open) return;
    setReference(order.payment?.reference ?? '');
    setAmountBs(order.pricing?.totalBs > 0 ? order.pricing.totalBs.toFixed(2) : '');
    setBankAccountId(ledgerQuery.data?.activeAccountKey ?? '');
    setDispatchMode('mark_completed_only');
    setNote('');
    setErrorMsg(null);
  }, [open, order.id]);

  useEffect(() => {
    if (open && !bankAccountId && ledgerQuery.data?.activeAccountKey) {
      setBankAccountId(ledgerQuery.data.activeAccountKey);
    }
  }, [open, bankAccountId, ledgerQuery.data?.activeAccountKey]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const digits = reference.replace(/\D/g, '');
    if (digits.length < 4) {
      setErrorMsg('Ingresa al menos 4 dígitos de la referencia de Pago Móvil.');
      return;
    }
    const parsedAmount = parseBsAmount(amountBs);
    if (amountBs.trim() && parsedAmount <= 0) {
      setErrorMsg('El monto en Bs no es válido.');
      return;
    }

    try {
      const res = await approveMutation.mutateAsync({
        orderId: order.id,
        reference: digits,
        amountBs: parsedAmount > 0 ? parsedAmount : null,
        bankAccountId: bankAccountId || null,
        dispatchMode,
        note: note.trim() || null,
      });
      toast.success(
        dispatchMode === 'mark_completed_only'
          ? `Orden ${res.order.code} completada y ref ${res.reference} quemada.`
          : `Orden ${res.order.code} aprobada y enviada a despacho.`
      );
      onSuccess?.();
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError
          ? err.message
          : 'No se pudo aprobar manualmente esta orden.'
      );
    }
  };

  return (
    <Modal
      open={open}
      onClose={approveMutation.isPending ? () => undefined : onClose}
      dismissible={!approveMutation.isPending}
      size="lg"
      title={`Aprobar pago manual · ${order.code}`}
      description="Contingencia bancaria: quema la referencia en paymentRefs, registra el ingreso en Caja Bs y actualiza el gasto del cliente en una sola transacción."
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={approveMutation.isPending}
            onClick={onClose}
          >
            Cancelar
          </Button>
          <Button
            type="submit"
            form="manual-approve-form"
            size="sm"
            variant={dispatchMode === 'mark_completed_only' ? 'success' : 'primary'}
            loading={approveMutation.isPending}
          >
            {dispatchMode === 'mark_completed_only'
              ? 'Completar y quemar ref'
              : 'Aprobar y despachar ahora'}
          </Button>
        </div>
      }
    >
      <form id="manual-approve-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="flex min-w-0 items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-100">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden />
          <div className="min-w-0 space-y-1 break-words">
            <p className="font-semibold text-amber-200">
              {isRescuedState
                ? `Estás rescatando una orden ${order.status === 'expired' ? 'Expirada' : 'Cancelada'}.`
                : 'Aprobación sin validación automática de Pabilo.'}
            </p>
            <p className="text-amber-100/80">
              Verifica en el extracto de tu banco que el pago de{' '}
              <strong className="text-white tabular">
                {order.pricing.totalBs > 0 ? formatBs(order.pricing.totalBs) : 'la orden'}
              </strong>{' '}
              realmente ingresó antes de confirmar.
            </p>
          </div>
        </div>

        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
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
          <Input
            label="Monto Bs recibido"
            required
            value={amountBs}
            onChange={(e) => setAmountBs(e.target.value)}
            placeholder="0,00"
            inputMode="decimal"
          />
        </div>

        <Select
          label="Cuenta Bs donde ingresó el pago"
          value={bankAccountId}
          onChange={(e) => setBankAccountId(e.target.value)}
          placeholder="Usar cuenta congelada de la orden"
          options={accounts.map((acc) => ({
            value: acc.accountKey,
            label: acc.isActive ? `${acc.label} (Activa)` : acc.label,
          }))}
        />

        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-300">
            ¿Cómo deseas cerrar esta orden?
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
                <span className="min-w-0 break-words">Ya la entregué por fuera</span>
              </div>
              <p className="mt-1 break-words text-xs text-slate-400">
                Solo completar y quemar ref. NO vuelve a llamar a Central One ni al proveedor.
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
                <span className="min-w-0 break-words">Aprobar y despachar ahora</span>
              </div>
              <p className="mt-1 break-words text-xs text-slate-400">
                Dispara el despacho real ({order.fulfillment === 'auto' ? 'Central One' : 'cola manual'}).
              </p>
            </button>
          </div>
        </div>

        <Textarea
          label="Nota interna (opcional)"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Ej. Confirmado en estado de cuenta BDV durante caída de Pabilo."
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
