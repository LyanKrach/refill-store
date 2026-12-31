import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fingerprint, Loader2, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { api } from '@/lib/api';
import { QUERY_KEYS } from '@/lib/constants';
import { formatRelative } from '@/lib/format';
import {
  isPasskeyCancellation,
  passkeyErrorMessage,
  registerPasskeyOnDevice,
  supportsPasskeys,
  type PasskeyItem,
} from '@/lib/passkeys';

export function PasskeysCard() {
  const queryClient = useQueryClient();
  const supported = supportsPasskeys();

  const [addOpen, setAddOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [registering, setRegistering] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<PasskeyItem | null>(null);

  const listQuery = useQuery({
    queryKey: QUERY_KEYS.passkeys,
    queryFn: () => api.get<{ items: PasskeyItem[] }>('/auth/passkeys'),
    staleTime: 30_000,
  });

  const deleteMutation = useMutation({
    mutationFn: (credentialId: string) =>
      api.delete<{ deleted: true; id: string }>(
        `/auth/passkeys/${encodeURIComponent(credentialId)}`
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.passkeys });
      toast.success('Llave de acceso eliminada.');
      setDeleteTarget(null);
    },
    onError: (err) => {
      toast.error(passkeyErrorMessage(err, 'No pudimos eliminar la llave de acceso.'));
    },
  });

  const handleRegister = async (event: React.FormEvent) => {
    event.preventDefault();
    if (registering) return;
    setRegistering(true);
    try {
      await registerPasskeyOnDevice(label);
      await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.passkeys });
      toast.success('Llave de acceso agregada a tu cuenta.');
      setLabel('');
      setAddOpen(false);
    } catch (error) {
      if (isPasskeyCancellation(error)) {
        toast('Registro cancelado.', { icon: 'ℹ️' });
      } else {
        toast.error(passkeyErrorMessage(error, 'No pudimos agregar la llave de acceso.'));
      }
    } finally {
      setRegistering(false);
    }
  };

  const items = listQuery.data?.items ?? [];

  return (
    <div className="mt-4 space-y-3 rounded-xl border border-base-600 bg-base-900/60 p-3.5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-neon-red/15 text-neon-red">
            <Fingerprint className="h-5 w-5" aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-white">
              Llaves de acceso (Huella / Face ID)
            </p>
            <p className="break-words text-xs text-slate-400">
              Inicia sesión en un toque usando biometría o PIN del dispositivo, sin contraseña.
            </p>
          </div>
        </div>

        {supported && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="shrink-0"
            leftIcon={<Plus className="h-4 w-4" aria-hidden />}
            onClick={() => {
              setLabel('');
              setAddOpen(true);
            }}
          >
            Agregar llave de acceso
          </Button>
        )}
      </div>

      {!supported ? (
        <p className="rounded-lg border border-base-700 bg-base-800/70 px-3 py-2 text-xs text-slate-400">
          Este navegador o dispositivo no es compatible con llaves de acceso (WebAuthn).
        </p>
      ) : listQuery.isLoading ? (
        <div className="flex items-center gap-2 py-2 text-xs text-slate-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          Cargando tus llaves de acceso…
        </div>
      ) : listQuery.isError ? (
        <p className="text-xs text-red-300">
          No pudimos cargar tus llaves de acceso. Intenta recargar la página.
        </p>
      ) : items.length === 0 ? (
        <p className="rounded-lg border border-dashed border-base-600 px-3 py-2.5 text-xs text-slate-400">
          Aún no has agregado ninguna llave de acceso en esta cuenta.
        </p>
      ) : (
        <ul className="space-y-2">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-base-700 bg-base-800/70 px-3 py-2.5"
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <ShieldCheck
                  className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400"
                  aria-hidden
                />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="truncate text-sm font-medium text-white">
                      {item.label}
                    </p>
                    {item.backedUp && (
                      <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                        Sincronizada
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-400">
                    {item.lastUsedAt
                      ? `Último uso: ${formatRelative(item.lastUsedAt as never)}`
                      : `Registrada: ${formatRelative(item.createdAt as never)}`}
                  </p>
                </div>
              </div>

              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="shrink-0 text-red-300 hover:bg-red-500/15 hover:text-red-200"
                leftIcon={<Trash2 className="h-3.5 w-3.5" aria-hidden />}
                onClick={() => setDeleteTarget(item)}
              >
                Eliminar
              </Button>
            </li>
          ))}
        </ul>
      )}

      <Modal
        open={addOpen}
        onClose={() => {
          if (!registering) setAddOpen(false);
        }}
        title="Agregar llave de acceso"
        description="Ponle un nombre opcional para reconocer este dispositivo."
        size="sm"
        dismissable={!registering}
      >
        <form onSubmit={handleRegister} className="space-y-4">
          <Input
            label="Nombre del dispositivo (opcional)"
            value={label}
            onChange={(e) => setLabel(e.target.value.slice(0, 60))}
            placeholder="Ej. Chrome en Android o Windows Hello"
            autoComplete="off"
            disabled={registering}
          />
          <p className="text-xs text-slate-400">
            Al continuar, tu dispositivo te pedirá confirmar con huella, Face ID o PIN.
          </p>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={registering}
              onClick={() => setAddOpen(false)}
            >
              Cancelar
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={registering}
              leftIcon={<Fingerprint className="h-4 w-4" aria-hidden />}
            >
              Registrar llave
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleteMutation.isPending) setDeleteTarget(null);
        }}
        title="Eliminar llave de acceso"
        description={
          deleteTarget
            ? `¿Seguro que deseas eliminar «${deleteTarget.label}»? Ya no podrás usarla para iniciar sesión.`
            : ''
        }
        size="sm"
        dismissable={!deleteMutation.isPending}
      >
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={deleteMutation.isPending}
            onClick={() => setDeleteTarget(null)}
          >
            Cancelar
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={deleteMutation.isPending}
            onClick={() => {
              if (deleteTarget) deleteMutation.mutate(deleteTarget.id);
            }}
          >
            Eliminar
          </Button>
        </div>
      </Modal>
    </div>
  );
}
