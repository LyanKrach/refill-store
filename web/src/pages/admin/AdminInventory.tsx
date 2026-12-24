import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  Pencil,
  Plus,
  Power,
  Search,
  Trash2,
} from 'lucide-react';
import toast from 'react-hot-toast';
import {
  useAdminInventory,
  useCreateInventoryAccounts,
  useDeleteInventoryAccount,
  useUpdateInventoryAccount,
} from '@/hooks/useAdmin';
import { useDocumentTitle } from '@/hooks/useMisc';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { Badge, EmptyState, Skeleton } from '@/components/ui/Feedback';
import { ConfirmDialog, Modal } from '@/components/ui/Modal';
import { ROUTES } from '@/lib/constants';
import { formatDateTime } from '@/lib/format';
import { cn, copyToClipboard, errorMessage } from '@/lib/utils';
import type { AccountInventoryItem, AccountInventoryStatus } from '@/types/models';

const DEFAULT_PRODUCT_ID = 'ia-cuenta-muse-incluido';

function countBulkPreviewLines(raw: string): number {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#')).length;
}

export function AdminInventory() {
  useDocumentTitle('Panel · Stock Cuentas');

  const [statusFilter, setStatusFilter] = useState<'' | AccountInventoryStatus>('available');
  const [search, setSearch] = useState('');
  const [mode, setMode] = useState<'single' | 'bulk'>('single');

  // Formulario individual
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailPassword, setEmailPassword] = useState('');
  const [notes, setNotes] = useState('');

  // Carga masiva
  const [bulkText, setBulkText] = useState('');
  const [bulkNotes, setBulkNotes] = useState('');

  // Visibilidad de contraseñas por fila
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Modales de edición / eliminación
  const [editing, setEditing] = useState<AccountInventoryItem | null>(null);
  const [editEmail, setEditEmail] = useState('');
  const [editPassword, setEditPassword] = useState('');
  const [editEmailPassword, setEditEmailPassword] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [deleting, setDeleting] = useState<AccountInventoryItem | null>(null);

  const inventory = useAdminInventory({
    status: statusFilter || undefined,
    productId: DEFAULT_PRODUCT_ID,
    search: search.trim() || undefined,
    limit: 200,
  });

  const createAccounts = useCreateInventoryAccounts();
  const updateAccount = useUpdateInventoryAccount();
  const deleteAccount = useDeleteInventoryAccount();

  const kpis = inventory.data?.kpis ?? {
    available: 0,
    deliveredTotal: 0,
    deliveredToday: 0,
    disabled: 0,
    total: 0,
  };
  const items = inventory.data?.items ?? [];
  const bulkCount = useMemo(() => countBulkPreviewLines(bulkText), [bulkText]);

  const handleCopy = async (text: string, key: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      toast.success('Copiado.');
      window.setTimeout(() => setCopiedKey(null), 1500);
    }
  };

  const handleSingleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password.trim()) {
      toast.error('Ingresa correo y contraseña.');
      return;
    }
    createAccounts.mutate(
      {
        productId: DEFAULT_PRODUCT_ID,
        serviceName: 'Muse IA',
        email: email.trim(),
        password: password.trim(),
        emailPassword: emailPassword.trim() || null,
        notes: notes.trim() || null,
      },
      {
        onSuccess: (res) => {
          if (res.createdCount > 0) {
            toast.success('Cuenta agregada al inventario.');
            setEmail('');
            setPassword('');
            setEmailPassword('');
            setNotes('');
          } else if (res.skippedDuplicates.length > 0) {
            toast.error('Ese correo ya existe en el inventario.');
          } else {
            toast.error(res.invalid[0]?.reason ?? 'Datos inválidos.');
          }
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  const handleBulkSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (bulkCount === 0) {
      toast.error('Pega al menos una cuenta.');
      return;
    }
    createAccounts.mutate(
      {
        productId: DEFAULT_PRODUCT_ID,
        serviceName: 'Muse IA',
        rawText: bulkText,
        notes: bulkNotes.trim() || null,
      },
      {
        onSuccess: (res) => {
          toast.success(
            `Creadas: ${res.createdCount} · Duplicadas omitidas: ${res.skippedDuplicates.length} · Inválidas: ${res.invalid.length}`
          );
          if (res.createdCount > 0) {
            setBulkText('');
          }
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  const openEdit = (item: AccountInventoryItem) => {
    setEditing(item);
    setEditEmail(item.email);
    setEditPassword(item.password);
    setEditEmailPassword(item.emailPassword ?? '');
    setEditNotes(item.notes ?? '');
  };

  const handleSaveEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    updateAccount.mutate(
      {
        id: editing.id,
        email: editEmail.trim(),
        password: editPassword.trim(),
        emailPassword: editEmailPassword.trim() || null,
        notes: editNotes.trim() || null,
      },
      {
        onSuccess: () => {
          toast.success('Cuenta actualizada.');
          setEditing(null);
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  const toggleStatus = (item: AccountInventoryItem) => {
    const next = item.status === 'available' ? 'disabled' : 'available';
    updateAccount.mutate(
      { id: item.id, status: next },
      {
        onSuccess: () => toast.success(next === 'available' ? 'Cuenta habilitada.' : 'Cuenta deshabilitada.'),
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Stock Cuentas</h1>
          <p className="text-sm text-slate-400">
            Inventario privado de Muse IA ($2.50 · Con correo incluido) para entrega instantánea automática.
          </p>
        </div>
        <Badge variant={kpis.available > 0 ? 'success' : 'danger'}>
          {kpis.available > 0 ? `${kpis.available} disponibles` : 'Sin stock (modo WhatsApp)'}
        </Badge>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card className="p-4">
          <p className="text-xs font-medium text-slate-400">Disponibles ahora</p>
          <p className={cn('mt-1 text-2xl font-black tabular', kpis.available > 0 ? 'text-emerald-400' : 'text-red-400')}>
            {kpis.available}
          </p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-slate-400">Entregadas hoy</p>
          <p className="mt-1 text-2xl font-black tabular text-white">{kpis.deliveredToday}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-slate-400">Entregadas totales</p>
          <p className="mt-1 text-2xl font-black tabular text-white">{kpis.deliveredTotal}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-slate-400">Deshabilitadas</p>
          <p className="mt-1 text-2xl font-black tabular text-amber-400">{kpis.disabled}</p>
        </Card>
      </div>

      {/* Carga rápida / masiva */}
      <Card className="space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setMode('single')}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-bold transition',
              mode === 'single'
                ? 'border-neon-red bg-neon-red/15 text-white'
                : 'border-base-600 bg-base-900 text-slate-400 hover:text-white'
            )}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
            Carga individual
          </button>
          <button
            type="button"
            onClick={() => setMode('bulk')}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-bold transition',
              mode === 'bulk'
                ? 'border-neon-red bg-neon-red/15 text-white'
                : 'border-base-600 bg-base-900 text-slate-400 hover:text-white'
            )}
          >
            <Layers className="h-3.5 w-3.5" aria-hidden />
            Carga masiva
          </button>
        </div>

        {mode === 'single' ? (
          <form onSubmit={handleSingleSubmit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Input
              label="Correo"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="cuenta@correo.com"
              required
            />
            <Input
              label="Contraseña Muse"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              required
            />
            <Input
              label="Contraseña del correo (opcional)"
              value={emailPassword}
              onChange={(e) => setEmailPassword(e.target.value)}
              placeholder="Opcional"
            />
            <Input
              label="Notas (opcional)"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Ej: 1B tokens verificado"
            />
            <div className="sm:col-span-2 lg:col-span-4 flex justify-end">
              <Button type="submit" loading={createAccounts.isPending} leftIcon={<Plus className="h-4 w-4" />}>
                Agregar cuenta
              </Button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleBulkSubmit} className="space-y-3">
            <div>
              <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                Una cuenta por línea (`correo:clave`, `correo:clave:claveCorreo` o separado por `|` / `,`)
              </label>
              <textarea
                value={bulkText}
                onChange={(e) => setBulkText(e.target.value)}
                rows={5}
                placeholder={'cuenta1@correo.com:ClaveMuse123\ncuenta2@correo.com:ClaveMuse456:ClaveBuzon789'}
                className="w-full rounded-xl border border-base-600 bg-base-900 px-3 py-2.5 font-mono text-xs text-white outline-none focus:border-neon-red/60"
              />
            </div>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <Input
                label="Nota por defecto (opcional)"
                value={bulkNotes}
                onChange={(e) => setBulkNotes(e.target.value)}
                placeholder="Ej: Lote 1B tokens"
                containerClassName="flex-1 min-w-[200px]"
              />
              <div className="flex items-center gap-3">
                <span className="text-xs text-slate-400">
                  Vista previa: <strong className="text-white">{bulkCount}</strong> línea(s)
                </span>
                <Button type="submit" loading={createAccounts.isPending} disabled={bulkCount === 0}>
                  Guardar lote
                </Button>
              </div>
            </div>
          </form>
        )}
      </Card>

      {/* Filtros + búsqueda */}
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            ['available', 'Disponibles'],
            ['delivered', 'Entregadas'],
            ['disabled', 'Deshabilitadas'],
            ['', 'Todas'],
          ] as const
        ).map(([val, label]) => (
          <button
            key={label}
            type="button"
            onClick={() => setStatusFilter(val)}
            className={cn(
              'rounded-full border px-3 py-1.5 text-xs font-bold transition',
              statusFilter === val
                ? 'border-neon-red bg-neon-red/15 text-white'
                : 'border-base-600 bg-base-800 text-slate-400 hover:text-white'
            )}
          >
            {label}
          </button>
        ))}

        <div className="min-w-[220px] flex-1">
          <Input
            placeholder="Buscar por correo u orden RF-XXXXXX…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            leftIcon={<Search className="h-4 w-4" aria-hidden />}
          />
        </div>
      </div>

      {/* Tabla / Lista */}
      {inventory.isLoading ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-20 rounded-2xl" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="Sin cuentas en esta vista"
          description="Agrega cuentas arriba para activar la entrega instantánea de Muse IA ($2.50)."
        />
      ) : (
        <Card className="overflow-x-auto p-0">
          <table className="w-full min-w-[680px] text-left text-xs">
            <thead className="border-b border-base-600 bg-base-900/60 text-[11px] uppercase tracking-wider text-slate-400">
              <tr>
                <th className="px-4 py-3">Correo / Notas</th>
                <th className="px-4 py-3">Credenciales</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3">Orden</th>
                <th className="px-4 py-3 text-right">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-base-700">
              {items.map((item) => {
                const revealed = Boolean(revealedIds[item.id]);
                const isDelivered = item.status === 'delivered';
                return (
                  <tr key={item.id} className="hover:bg-base-700/30">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <KeyRound className="h-3.5 w-3.5 shrink-0 text-neon-crimson" aria-hidden />
                        <span className="font-semibold text-white">{item.email}</span>
                        <button
                          type="button"
                          onClick={() => void handleCopy(item.email, `em-${item.id}`)}
                          className="rounded p-1 text-slate-500 hover:text-white"
                          aria-label="Copiar correo"
                        >
                          {copiedKey === `em-${item.id}` ? (
                            <Check className="h-3 w-3 text-emerald-400" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </div>
                      {item.notes && <p className="mt-0.5 text-[11px] text-slate-400">{item.notes}</p>}
                      <p className="mt-0.5 text-[10px] text-slate-500">{formatDateTime(item.createdAt)}</p>
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-200">
                      <div className="flex items-center gap-1.5">
                        <span>{revealed ? item.password : '••••••••'}</span>
                        <button
                          type="button"
                          onClick={() => setRevealedIds((p) => ({ ...p, [item.id]: !p[item.id] }))}
                          className="rounded p-1 text-slate-500 hover:text-white"
                          aria-label={revealed ? 'Ocultar clave' : 'Ver clave'}
                        >
                          {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCopy(item.password, `pw-${item.id}`)}
                          className="rounded p-1 text-slate-500 hover:text-white"
                          aria-label="Copiar contraseña Muse"
                        >
                          {copiedKey === `pw-${item.id}` ? (
                            <Check className="h-3 w-3 text-emerald-400" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </div>
                      {item.emailPassword && (
                        <div className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-400">
                          <span>Correo: {revealed ? item.emailPassword : '••••••••'}</span>
                          <button
                            type="button"
                            onClick={() => void handleCopy(item.emailPassword!, `epw-${item.id}`)}
                            className="rounded p-0.5 text-slate-500 hover:text-white"
                            aria-label="Copiar contraseña del correo"
                          >
                            <Copy className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <Badge
                        variant={
                          item.status === 'available'
                            ? 'success'
                            : item.status === 'delivered'
                              ? 'brand'
                              : 'warning'
                        }
                      >
                        {item.status === 'available'
                          ? 'Disponible'
                          : item.status === 'delivered'
                            ? 'Entregada'
                            : 'Deshabilitada'}
                      </Badge>
                    </td>
                    <td className="px-4 py-3">
                      {item.orderId && item.orderCode ? (
                        <Link
                          to={ROUTES.adminOrder(item.orderId)}
                          className="font-mono font-semibold text-neon-crimson hover:underline"
                        >
                          {item.orderCode}
                        </Link>
                      ) : (
                        <span className="text-slate-600">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {isDelivered ? (
                        <span className="text-[11px] text-slate-500">Bloqueada</span>
                      ) : (
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => openEdit(item)}
                            className="rounded-lg border border-base-600 p-1.5 text-slate-300 hover:border-neon-red/50 hover:text-white"
                            aria-label="Editar cuenta"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => toggleStatus(item)}
                            className="rounded-lg border border-base-600 p-1.5 text-slate-300 hover:border-amber-400/50 hover:text-amber-300"
                            aria-label={item.status === 'available' ? 'Deshabilitar' : 'Habilitar'}
                          >
                            <Power className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleting(item)}
                            className="rounded-lg border border-base-600 p-1.5 text-slate-300 hover:border-red-500/50 hover:text-red-400"
                            aria-label="Eliminar cuenta"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      )}

      {/* Modal Editar */}
      <Modal open={Boolean(editing)} onClose={() => setEditing(null)} title="Editar cuenta">
        <form onSubmit={handleSaveEdit} className="space-y-3">
          <Input label="Correo" type="email" value={editEmail} onChange={(e) => setEditEmail(e.target.value)} required />
          <Input label="Contraseña Muse" value={editPassword} onChange={(e) => setEditPassword(e.target.value)} required />
          <Input
            label="Contraseña del correo (opcional)"
            value={editEmailPassword}
            onChange={(e) => setEditEmailPassword(e.target.value)}
          />
          <Input label="Notas (opcional)" value={editNotes} onChange={(e) => setEditNotes(e.target.value)} />
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" type="button" onClick={() => setEditing(null)}>
              Cancelar
            </Button>
            <Button type="submit" loading={updateAccount.isPending}>
              Guardar cambios
            </Button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (!deleting) return;
          deleteAccount.mutate(deleting.id, {
            onSuccess: () => {
              toast.success('Cuenta eliminada.');
              setDeleting(null);
            },
            onError: (err) => toast.error(errorMessage(err)),
          });
        }}
        title="Eliminar cuenta del stock"
        message={`¿Seguro que deseas eliminar ${deleting?.email ?? ''}?`}
        confirmLabel="Eliminar"
        destructive
        loading={deleteAccount.isPending}
      />
    </div>
  );
}
