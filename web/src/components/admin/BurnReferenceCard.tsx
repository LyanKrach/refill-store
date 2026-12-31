/**
 * Tarjeta compacta de contingencia bancaria para quemar referencias de Pago Móvil
 * directamente en `paymentRefs` (bloquea reuso futuro cuando Pabilo reconecte),
 * con soporte opcional de referencias alternas (ej. 13 dígitos BDV + 12 cliente).
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Flame, HelpCircle, ShieldAlert } from 'lucide-react';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input, Select } from '@/components/ui/Field';
import { ApiError } from '@/lib/api';
import { formatBs } from '@/lib/format';
import {
  useAdminBankLedger,
  useBurnPaymentReference,
  type BurnPaymentReferenceResponse,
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

function parseAlternateRefs(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface BurnReferencePrefill {
  key: number;
  reference?: string;
  alternateReferences?: string;
  amountBs?: string;
  note?: string;
}

interface BurnReferenceCardProps {
  prefill?: BurnReferencePrefill | null;
}

export function BurnReferenceCard({ prefill }: BurnReferenceCardProps) {
  const ledgerQuery = useAdminBankLedger({});
  const burnMutation = useBurnPaymentReference();

  const [reference, setReference] = useState('');
  const [alternateRefsInput, setAlternateRefsInput] = useState('');
  const [amountBs, setAmountBs] = useState('');
  const [bankAccountId, setBankAccountId] = useState('');
  const [orderCode, setOrderCode] = useState('');
  const [note, setNote] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [burnedResult, setBurnedResult] = useState<BurnPaymentReferenceResponse | null>(null);

  const accounts = ledgerQuery.data?.accounts ?? [];

  useEffect(() => {
    if (!bankAccountId && ledgerQuery.data?.activeAccountKey) {
      setBankAccountId(ledgerQuery.data.activeAccountKey);
    }
  }, [bankAccountId, ledgerQuery.data?.activeAccountKey]);

  useEffect(() => {
    if (!prefill) return;
    if (prefill.reference !== undefined) setReference(prefill.reference);
    if (prefill.alternateReferences !== undefined) setAlternateRefsInput(prefill.alternateReferences);
    if (prefill.amountBs !== undefined) setAmountBs(prefill.amountBs);
    if (prefill.note !== undefined) setNote(prefill.note);
    setErrorMsg(null);
    setBurnedResult(null);
  }, [prefill?.key]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setBurnedResult(null);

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

    const alternateReferences = parseAlternateRefs(alternateRefsInput);

    try {
      const res = await burnMutation.mutateAsync({
        reference: digits,
        alternateReferences,
        amountBs: parsedAmount,
        bankAccountId: bankAccountId || null,
        orderCode: orderCode.trim() || null,
        note: note.trim() || null,
      });
      setBurnedResult(res);
      setReference('');
      setAlternateRefsInput('');
      setAmountBs('');
      setOrderCode('');
      setNote('');
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorMsg(err.message);
      } else {
        setErrorMsg('No se pudo quemar la referencia. Intenta nuevamente.');
      }
    }
  };

  return (
    <Card className="min-w-0 max-w-full overflow-x-hidden border-amber-500/35 bg-amber-950/15 p-4 sm:p-5">
      <CardHeader
        icon={<Flame className="h-5 w-5 text-amber-400" aria-hidden />}
        title="Quemar referencia suelta (Contingencia bancaria)"
        description="Bloquea una referencia de Pago Móvil (y alternas opcionales) en paymentRefs sin tocar Caja Bs."
      />

      <form onSubmit={handleSubmit} className="mt-4 space-y-3">
        <div className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-12">
          <div className="min-w-0 lg:col-span-3">
            <Input
              label="Referencia principal"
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

          <div className="min-w-0 lg:col-span-3">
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
              className="font-mono"
            />
          </div>

          <div className="min-w-0 lg:col-span-2">
            <Input
              label="Monto Bs"
              required
              value={amountBs}
              onChange={(e) => setAmountBs(e.target.value)}
              placeholder="0,00"
              inputMode="decimal"
            />
          </div>

          <div className="min-w-0 lg:col-span-4">
            <Select
              label="Cuenta Bs"
              value={bankAccountId}
              onChange={(e) => setBankAccountId(e.target.value)}
              placeholder="Cuenta activa por defecto"
              options={accounts.map((acc) => ({
                value: acc.accountKey,
                label: acc.isActive ? `${acc.bankCode} · ${acc.phone} (Activa)` : `${acc.bankCode} · ${acc.phone}`,
              }))}
            />
          </div>
        </div>

        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <Input
            label="Orden relacionada (opc.)"
            value={orderCode}
            onChange={(e) => setOrderCode(e.target.value)}
            placeholder="RF-XXXXXX"
            className="font-mono uppercase"
          />
          <Input
            label="Nota interna (opc.)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Entregada WhatsApp"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <p className="min-w-0 flex-1 break-words text-xs text-amber-200/80">
            <AlertTriangle className="mr-1 inline h-3.5 w-3.5 align-text-bottom" aria-hidden />
            No crea ingresos en Caja Bs: solo blinda la(s) referencia(s) en{' '}
            <code className="font-mono">paymentRefs</code>.
          </p>
          <Button
            type="submit"
            size="sm"
            loading={burnMutation.isPending}
            leftIcon={<Flame className="h-4 w-4" aria-hidden />}
          >
            Quemar referencia
          </Button>
        </div>
      </form>

      {errorMsg && (
        <div className="mt-3 flex min-w-0 items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-300" aria-hidden />
          <span className="min-w-0 break-words">{errorMsg}</span>
        </div>
      )}

      {burnedResult && (
        <div className="mt-3 flex min-w-0 items-start gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm text-emerald-100">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-300" aria-hidden />
          <div className="min-w-0 flex-1 break-words">
            <p className="font-semibold text-emerald-300">
              Referencia <span className="font-mono">{burnedResult.reference}</span> quemada correctamente ({formatBs(burnedResult.amountBs)}).
            </p>
            <p className="mt-0.5 text-xs text-emerald-100/80">
              Candados creados: <span className="font-mono">{burnedResult.lockIds.join(', ')}</span>
              {burnedResult.orderCode ? ` · Orden: ${burnedResult.orderCode}` : ''}
              {' · '}Cuenta: {burnedResult.bankLabel}
            </p>
          </div>
        </div>
      )}
    </Card>
  );
}
