import { useState } from 'react';
import { Check, Copy, Eye, EyeOff, KeyRound, ShieldCheck } from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { copyToClipboard } from '@/lib/utils';
import type { DeliveredAccount } from '@/types/models';

interface DeliveredAccountCardProps {
  account: DeliveredAccount;
  title?: string;
  isAdmin?: boolean;
}

export function DeliveredAccountCard({
  account,
  title = 'Tu cuenta de Muse IA está lista',
  isAdmin = false,
}: DeliveredAccountCardProps) {
  const [reveal, setReveal] = useState(!isAdmin);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const handleCopy = async (value: string, key: string, label: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      toast.success(`${label} copiado.`);
      window.setTimeout(() => setCopiedKey(null), 1800);
    }
  };

  const fullText = [
    `Correo: ${account.email}`,
    `Contraseña Muse: ${account.password}`,
    ...(account.emailPassword ? [`Contraseña correo: ${account.emailPassword}`] : []),
    ...(account.notes ? [`Notas: ${account.notes}`] : []),
  ].join('\n');

  const rows: Array<{ key: string; label: string; value: string; secret?: boolean }> = [
    { key: 'email', label: 'Correo', value: account.email },
    { key: 'password', label: 'Contraseña Muse', value: account.password, secret: true },
    ...(account.emailPassword
      ? [{ key: 'emailPassword', label: 'Contraseña del correo', value: account.emailPassword, secret: true }]
      : []),
  ];

  return (
    <div className="rounded-2xl border border-emerald-500/35 bg-emerald-500/5 p-4 text-left">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-bold text-emerald-100">
          <KeyRound className="h-4 w-4 text-emerald-400" aria-hidden />
          {title}
        </h3>
        {isAdmin && (
          <button
            type="button"
            onClick={() => setReveal((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg border border-base-600 bg-base-800 px-2 py-1 text-[11px] font-semibold text-slate-300 hover:text-white"
          >
            {reveal ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            {reveal ? 'Ocultar' : 'Mostrar'}
          </button>
        )}
      </div>

      <div className="space-y-2">
        {rows.map((row) => (
          <div
            key={row.key}
            className="flex items-center justify-between gap-2 rounded-xl border border-base-600 bg-base-900 px-3 py-2.5"
          >
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                {row.label}
              </p>
              <p className="truncate font-mono text-sm font-bold text-white">
                {row.secret && !reveal ? '••••••••••' : row.value}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleCopy(row.value, row.key, row.label)}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-base-600 bg-base-800 px-2.5 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-neon-red/50 hover:text-white"
            >
              {copiedKey === row.key ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              Copiar
            </button>
          </div>
        ))}
      </div>

      {account.notes && (
        <p className="mt-2.5 rounded-lg bg-base-900/70 px-3 py-2 text-xs text-slate-300">
          {account.notes}
        </p>
      )}

      <div className="mt-3">
        <Button
          variant="primary"
          size="md"
          fullWidth
          leftIcon={
            copiedKey === 'all' ? (
              <Check className="h-4 w-4" aria-hidden />
            ) : (
              <Copy className="h-4 w-4" aria-hidden />
            )
          }
          onClick={() => void handleCopy(fullText, 'all', 'Todo')}
        >
          {copiedKey === 'all' ? 'Credenciales copiadas' : 'Copiar todo'}
        </Button>
      </div>

      {!isAdmin && (
        <p className="mt-3 flex items-start gap-1.5 text-[11px] leading-relaxed text-slate-400">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden />
          Te recomendamos cambiar la contraseña de acceso al ingresar para mayor seguridad.
        </p>
      )}
    </div>
  );
}
