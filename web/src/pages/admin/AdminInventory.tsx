import { useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  Lock,
  Pencil,
  Plus,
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
import { Input, Select, Textarea } from '@/components/ui/Field';
import { Badge, EmptyState, Skeleton } from '@/components/ui/Feedback';
import { ConfirmDialog, Modal } from '@/components/ui/Modal';
import { formatDateTime } from '@/lib/format';
import { cn, copyToClipboard, errorMessage } from '@/lib/utils';
import type { AccountInventoryItem, AccountInventoryStatus } from '@/types/models';

const PRESET_SERVICES = [
  'Muse IA',
  'Netflix',
  'Disney+',
  'HBO Max',
  'Prime Video',
  'Flujo TV',
  'Paramount+',
  'Crunchyroll',
  'Apple TV+',
] as const;

const OTHER_SERVICE = '__other__';
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

interface BulkPreviewRow {
  line: string;
  valid: boolean;
  email?: string;
  password?: string;
  emailPassword?: string | null;
  notes?: string | null;
  reason?: string;
}

function parseBulkPreview(raw: string): BulkPreviewRow[] {
  const rows: BulkPreviewRow[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    let sep = ':';
    if (line.includes('|')) sep = '|';
    else if (line.includes(',')) sep = ',';

    const parts = line.split(sep).map((p) => p.trim());
    const email = (parts[0] ?? '').toLowerCase();
    const password = parts[1] ?? '';
    const emailPassword = parts[2] || null;
    const notes = parts.slice(3).join(sep).trim() || null;

    if (!EMAIL_REGEX.test(email)) {
      rows.push({ line, valid: false, reason: 'Correo inválido' });
      continue;
    }
    if (!password) {
      rows.push({ line, valid: false, reason: 'Falta contraseña' });
      continue;
    }
    rows.push({ line, valid: true, email, password, emailPassword, notes });
  }
  return rows;
}

function statusMeta(item: AccountInventoryItem): {
  label: string;
  variant: 'success' | 'info' | 'default' | 'warning';
} {
  if (item.status === 'available') {
    return { label: 'Disponible', variant: 'success' };
  }
  if (item.status === 'disabled') {
    return { label: 'Inactiva', variant: 'default' };
  }
  if (item.wasDelivered || item.orderCode) {
    return { label: 'En uso / Entregada', variant: 'warning' };
  }
  return { label: 'En uso', variant: 'info' };
}

function ServicePicker({
  value,
  customValue,
  onSelect,
  onCustomChange,
}: {
  value: string;
  customValue: string;
  onSelect: (next: string) => void;
  onCustomChange: (next: string) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5">
        {PRESET_SERVICES.map((svc) => {
          const active = value === svc;
          return (
            <button
              key={svc}
              type="button"
              onClick={() => onSelect(svc)}
              className={cn(
                'rounded-full border px-2.5 py-1 text-xs font-medium transition',
                active
                  ? 'border-neon-red bg-neon-red/20 text-white'
                  : 'border-base-600 bg-base-900 text-slate-300 hover:border-base-500 hover:text-white'
              )}
            >
              {svc}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => onSelect(OTHER_SERVICE)}
          className={cn(
            'rounded-full border px-2.5 py-1 text-xs font-medium transition',
            value === OTHER_SERVICE
              ? 'border-neon-red bg-neon-red/20 text-white'
              : 'border-base-600 bg-base-900 text-slate-300 hover:border-base-500 hover:text-white'
          )}
        >
          Otro…
        </button>
      </div>
      {value === OTHER_SERVICE && (
        <Input
          placeholder="Nombre del servicio (ej. ChatGPT Plus, Spotify, Canva)"
          value={customValue}
          onChange={(e) => onCustomChange(e.target.value)}
          maxLength={80}
          required
        />
      )}
    </div>
  );
}

function buildCopyAllText(item: AccountInventoryItem): string {
  const lines = [
    `Servicio: ${item.serviceName}`,
    `Correo: ${item.email}`,
    `Clave: ${item.password}`,
  ];
  if (item.emailPassword) {
    lines.push(`Clave correo: ${item.emailPassword}`);
  }
  if (item.assignedTo) {
    lines.push(`Etiqueta: ${item.assignedTo}`);
  }
  if (item.notes) {
    lines.push(`Notas: ${item.notes}`);
  }
  return lines.join('\n');
}

export function AdminInventory() {
  useDocumentTitle('Panel · Mis Cuentas');

  // Filtros
  const [serviceFilter, setServiceFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | AccountInventoryStatus>('');
  const [search, setSearch] = useState('');
  const [mode, setMode] = useState<'single' | 'bulk'>('single');

  // Formulario individual
  const [serviceChoice, setServiceChoice] = useState<string>('Muse IA');
  const [customService, setCustomService] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailPassword, setEmailPassword] = useState('');
  const [assignedTo, setAssignedTo] = useState('');
  const [notes, setNotes] = useState('');
  const [initialStatus, setInitialStatus] = useState<'available' | 'in_use'>('available');

  // Carga masiva
  const [bulkServiceChoice, setBulkServiceChoice] = useState<string>('Muse IA');
  const [bulkCustomService, setBulkCustomService] = useState('');
  const [bulkAssignedTo, setBulkAssignedTo] = useState('');
  const [bulkNotes, setBulkNotes] = useState('');
  const [bulkStatus, setBulkStatus] = useState<'available' | 'in_use'>('available');
  const [bulkText, setBulkText] = useState('');

  // Visibilidad de contraseñas y copiado
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Modal de edición
  const [editing, setEditing] = useState<AccountInventoryItem | null>(null);
  const [editServiceChoice, setEditServiceChoice] = useState<string>('Muse IA');
  const [editCustomService, setEditCustomService] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editPassword, setEditPassword] = useState('');
  const [editEmailPassword, setEditEmailPassword] = useState('');
  const [editAssignedTo, setEditAssignedTo] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editStatus, setEditStatus] = useState<'available' | 'in_use' | 'disabled'>('available');

  // Confirmación de eliminación
  const [deleting, setDeleting] = useState<AccountInventoryItem | null>(null);

  const inventory = useAdminInventory({
    serviceName: serviceFilter || undefined,
    status: statusFilter || undefined,
    q: search.trim() || undefined,
    limit: 300,
  });

  const createAccounts = useCreateInventoryAccounts();
  const updateAccount = useUpdateInventoryAccount();
  const deleteAccount = useDeleteInventoryAccount();

  const kpis = inventory.data?.kpis ?? {
    total: 0,
    available: 0,
    inUse: 0,
    disabled: 0,
  };
  const items = inventory.data?.items ?? [];
  const availableServices = useMemo(() => {
    const merged = new Map<string, string>();
    for (const s of inventory.data?.services ?? []) {
      merged.set(s.toLowerCase(), s);
    }
    return Array.from(merged.values()).sort((a, b) =>
      a.localeCompare(b, 'es', { sensitivity: 'base' })
    );
  }, [inventory.data?.services]);

  const bulkPreview = useMemo(() => parseBulkPreview(bulkText), [bulkText]);
  const validBulkCount = bulkPreview.filter((r) => r.valid).length;
  const invalidBulkCount = bulkPreview.length - validBulkCount;

  const resolveService = (choice: string, custom: string) =>
    choice === OTHER_SERVICE ? custom.trim() : choice;

  const handleCopy = async (text: string, key: string, label = 'Copiado.') => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      toast.success(label);
      window.setTimeout(() => setCopiedKey(null), 1500);
    }
  };

  const handleSingleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const serviceName = resolveService(serviceChoice, customService);
    if (!serviceName) {
      toast.error('Indica el servicio.');
      return;
    }
    if (!email.trim() || !password.trim()) {
      toast.error('Ingresa correo y contraseña.');
      return;
    }
    createAccounts.mutate(
      {
        serviceName,
        email: email.trim(),
        password: password.trim(),
        emailPassword: emailPassword.trim() || null,
        assignedTo: assignedTo.trim() || null,
        notes: notes.trim() || null,
        status: initialStatus,
      },
      {
        onSuccess: (res) => {
          if (res.createdCount > 0) {
            toast.success(`Cuenta de ${serviceName} guardada.`);
            setEmail('');
            setPassword('');
            setEmailPassword('');
            setAssignedTo('');
            setNotes('');
          } else if (res.skippedDuplicates.length > 0) {
            toast.error(`Ya existe una cuenta activa de ${serviceName} con ese correo.`);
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
    const serviceName = resolveService(bulkServiceChoice, bulkCustomService);
    if (!serviceName) {
      toast.error('Indica el servicio para el lote.');
      return;
    }
    if (validBulkCount === 0) {
      toast.error('Pega al menos una línea válida.');
      return;
    }
    createAccounts.mutate(
      {
        serviceName,
        assignedTo: bulkAssignedTo.trim() || null,
        notes: bulkNotes.trim() || null,
        status: bulkStatus,
        rawText: bulkText,
      },
      {
        onSuccess: (res) => {
          toast.success(
            `${serviceName} → Guardadas: ${res.createdCount} · Duplicadas: ${res.skippedDuplicates.length} · Inválidas: ${res.invalid.length}`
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
    const isPreset = (PRESET_SERVICES as readonly string[]).includes(item.serviceName);
    setEditServiceChoice(isPreset ? item.serviceName : OTHER_SERVICE);
    setEditCustomService(isPreset ? '' : item.serviceName);
    setEditEmail(item.email);
    setEditPassword(item.password);
    setEditEmailPassword(item.emailPassword ?? '');
    setEditAssignedTo(item.assignedTo ?? '');
    setEditNotes(item.notes ?? '');
    setEditStatus(item.status === 'delivered' ? 'in_use' : item.status);
  };

  const handleSaveEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const serviceName = resolveService(editServiceChoice, editCustomService);
    if (!serviceName) {
      toast.error('Indica el servicio.');
      return;
    }
    updateAccount.mutate(
      {
        id: editing.id,
        serviceName,
        email: editEmail.trim(),
        password: editPassword.trim(),
        emailPassword: editEmailPassword.trim() || null,
        assignedTo: editAssignedTo.trim() || null,
        notes: editNotes.trim() || null,
        status: editStatus,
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

  const handleQuickStatus = (
    item: AccountInventoryItem,
    next: 'available' | 'in_use' | 'disabled'
  ) => {
    const currentNormalized = item.status === 'delivered' ? 'in_use' : item.status;
    if (next === currentNormalized) return;
    updateAccount.mutate(
      { id: item.id, status: next },
      {
        onSuccess: () => {
          const label =
            next === 'available' ? 'Disponible' : next === 'in_use' ? 'En uso' : 'Inactiva';
          toast.success(`Estado cambiado a ${label}.`);
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  const handleConfirmDelete = () => {
    if (!deleting) return;
    deleteAccount.mutate(deleting.id, {
      onSuccess: () => {
        toast.success('Cuenta eliminada.');
        setDeleting(null);
      },
      onError: (err) => toast.error(errorMessage(err)),
    });
  };

  return (
    <div className="space-y-5">
      {/* Encabezado */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-white">
            <KeyRound className="h-6 w-6 text-neon-red" aria-hidden />
            Mis Cuentas
          </h1>
          <p className="mt-0.5 text-sm text-slate-400">
            Gestor personal privado para llevar control de correos y contraseñas por servicio. No se expone ni entrega automáticamente a clientes.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-base-600 bg-base-800 px-3 py-1 text-xs font-medium text-slate-300">
          <Lock className="h-3.5 w-3.5 text-neon-red" aria-hidden />
          Solo Admin · Sin entrega automática
        </span>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card className="border-base-600 bg-base-800 p-4">
          <p className="text-xs font-medium text-slate-400">Total guardadas</p>
          <p className="mt-1 text-2xl font-bold text-white tabular">{kpis.total}</p>
        </Card>
        <Card className="border-emerald-500/20 bg-base-800 p-4">
          <p className="text-xs font-medium text-emerald-300/90">Disponibles</p>
          <p className="mt-1 text-2xl font-bold text-emerald-400 tabular">{kpis.available}</p>
        </Card>
        <Card className="border-sky-500/20 bg-base-800 p-4">
          <p className="text-xs font-medium text-sky-300/90">En uso</p>
          <p className="mt-1 text-2xl font-bold text-sky-400 tabular">{kpis.inUse}</p>
        </Card>
        <Card className="border-base-600 bg-base-800 p-4">
          <p className="text-xs font-medium text-slate-400">Inactivas</p>
          <p className="mt-1 text-2xl font-bold text-slate-300 tabular">{kpis.disabled}</p>
        </Card>
      </div>

      {/* Formulario de alta: Individual / Carga masiva */}
      <Card className="border-base-600 bg-base-800 p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-white">Agregar cuenta</h2>
          <div className="flex rounded-xl border border-base-600 bg-base-900 p-0.5">
            <button
              type="button"
              onClick={() => setMode('single')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition',
                mode === 'single'
                  ? 'bg-neon-red text-white'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
              Individual
            </button>
            <button
              type="button"
              onClick={() => setMode('bulk')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition',
                mode === 'bulk'
                  ? 'bg-neon-red text-white'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              <Layers className="h-3.5 w-3.5" aria-hidden />
              Carga masiva
            </button>
          </div>
        </div>

        {mode === 'single' ? (
          <form onSubmit={handleSingleSubmit} className="space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">Servicio</label>
              <ServicePicker
                value={serviceChoice}
                customValue={customService}
                onSelect={setServiceChoice}
                onCustomChange={setCustomService}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Correo *</label>
                <Input
                  type="email"
                  placeholder="ejemplo@correo.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Contraseña *</label>
                <Input
                  placeholder="Clave de la cuenta"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Clave del correo (opcional)</label>
                <Input
                  placeholder="Solo si aplica"
                  value={emailPassword}
                  onChange={(e) => setEmailPassword(e.target.value)}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Etiqueta / Uso (opcional)</label>
                <Input
                  placeholder="Mía, Stock libre, Cliente X…"
                  value={assignedTo}
                  onChange={(e) => setAssignedTo(e.target.value)}
                  maxLength={100}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Notas (opcional)</label>
                <Input
                  placeholder="PIN, 1B tokens, renovación…"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  maxLength={500}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Estado inicial</label>
                <Select
                  value={initialStatus}
                  onChange={(e) => setInitialStatus(e.target.value as 'available' | 'in_use')}
                  options={[
                    { value: 'available', label: 'Disponible' },
                    { value: 'in_use', label: 'En uso' },
                  ]}
                />
              </div>
            </div>

            <div className="flex justify-end">
              <Button type="submit" loading={createAccounts.isPending}>
                <Plus className="h-4 w-4" aria-hidden />
                Guardar cuenta
              </Button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleBulkSubmit} className="space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                Servicio para todo el lote
              </label>
              <ServicePicker
                value={bulkServiceChoice}
                customValue={bulkCustomService}
                onSelect={setBulkServiceChoice}
                onCustomChange={setBulkCustomService}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Etiqueta del lote (opcional)</label>
                <Input
                  placeholder="Stock libre, Lote Dic…"
                  value={bulkAssignedTo}
                  onChange={(e) => setBulkAssignedTo(e.target.value)}
                  maxLength={100}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Notas del lote (opcional)</label>
                <Input
                  placeholder="PIN, renovación, plan…"
                  value={bulkNotes}
                  onChange={(e) => setBulkNotes(e.target.value)}
                  maxLength={500}
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Estado inicial</label>
                <Select
                  value={bulkStatus}
                  onChange={(e) => setBulkStatus(e.target.value as 'available' | 'in_use')}
                  options={[
                    { value: 'available', label: 'Disponible' },
                    { value: 'in_use', label: 'En uso' },
                  ]}
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs text-slate-400">
                Una cuenta por línea: <code className="text-slate-200">correo:clave</code> o{' '}
                <code className="text-slate-200">correo:clave:claveCorreo</code> (separado por{' '}
                <code className="text-slate-200">:</code>, <code className="text-slate-200">|</code>{' '}
                o <code className="text-slate-200">,</code>)
              </label>
              <Textarea
                rows={5}
                className="font-mono text-xs"
                placeholder={'cuenta1@correo.com:Clave123\ncuenta2@correo.com:Clave456:ClaveCorreo789'}
                value={bulkText}
                onChange={(e) => setBulkText(e.target.value)}
              />
            </div>

            {bulkPreview.length > 0 && (
              <div className="space-y-2 rounded-xl border border-base-600 bg-base-900 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-white">Vista previa del lote</span>
                  <div className="flex gap-2">
                    <span className="text-emerald-400">{validBulkCount} válidas</span>
                    {invalidBulkCount > 0 && (
                      <span className="text-red-400">{invalidBulkCount} inválidas</span>
                    )}
                  </div>
                </div>
                <div className="max-h-40 space-y-1 overflow-y-auto pr-1 text-xs">
                  {bulkPreview.slice(0, 50).map((row, idx) => (
                    <div
                      key={`${row.line}-${idx}`}
                      className={cn(
                        'flex flex-wrap items-center justify-between gap-2 rounded-lg px-2 py-1',
                        row.valid ? 'bg-base-800 text-slate-200' : 'bg-red-950/50 text-red-300'
                      )}
                    >
                      {row.valid ? (
                        <>
                          <span className="font-mono">{row.email}</span>
                          <span className="text-slate-400">
                            {row.emailPassword ? 'clave + clave correo' : 'solo clave'}
                            {row.notes ? ` · ${row.notes}` : ''}
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="truncate font-mono">{row.line}</span>
                          <span className="shrink-0 font-medium">{row.reason}</span>
                        </>
                      )}
                    </div>
                  ))}
                  {bulkPreview.length > 50 && (
                    <p className="pt-1 text-center text-slate-400">
                      …y {bulkPreview.length - 50} línea(s) más.
                    </p>
                  )}
                </div>
              </div>
            )}

            <div className="flex justify-end">
              <Button
                type="submit"
                loading={createAccounts.isPending}
                disabled={validBulkCount === 0}
              >
                <Layers className="h-4 w-4" aria-hidden />
                Guardar {validBulkCount > 0 ? `${validBulkCount} cuenta(s)` : 'lote'}
              </Button>
            </div>
          </form>
        )}
      </Card>

      {/* Filtros y búsqueda */}
      <Card className="border-base-600 bg-base-800 p-4">
        <div className="flex flex-col gap-3">
          {/* Chips de servicio */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setServiceFilter('')}
              className={cn(
                'rounded-full border px-2.5 py-1 text-xs font-medium transition',
                serviceFilter === ''
                  ? 'border-neon-red bg-neon-red/20 text-white'
                  : 'border-base-600 bg-base-900 text-slate-300 hover:text-white'
              )}
            >
              Todos los servicios
            </button>
            {availableServices.map((svc) => (
              <button
                key={svc}
                type="button"
                onClick={() => setServiceFilter(svc)}
                className={cn(
                  'rounded-full border px-2.5 py-1 text-xs font-medium transition',
                  serviceFilter.toLowerCase() === svc.toLowerCase()
                    ? 'border-neon-red bg-neon-red/20 text-white'
                    : 'border-base-600 bg-base-900 text-slate-300 hover:text-white'
                )}
              >
                {svc}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500"
                aria-hidden
              />
              <Input
                className="pl-9"
                placeholder="Buscar por correo, servicio, etiqueta o notas…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { value: '', label: 'Todas' },
                  { value: 'available', label: 'Disponibles' },
                  { value: 'in_use', label: 'En uso' },
                  { value: 'disabled', label: 'Inactivas' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value || 'all'}
                  type="button"
                  onClick={() => setStatusFilter(opt.value)}
                  className={cn(
                    'rounded-lg border px-2.5 py-1.5 text-xs font-medium transition',
                    statusFilter === opt.value
                      ? 'border-neon-red bg-neon-red text-white'
                      : 'border-base-600 bg-base-900 text-slate-300 hover:text-white'
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </Card>

      {/* Listado responsive */}
      {inventory.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : items.length === 0 ? (
        <Card className="border-base-600 bg-base-800 p-6">
          <EmptyState
            icon={<KeyRound className="h-8 w-8 text-slate-500" aria-hidden />}
            title="Sin cuentas para mostrar"
            description={
              serviceFilter || statusFilter || search.trim()
                ? 'Prueba quitando algún filtro o cambiando la búsqueda.'
                : 'Agrega tu primera cuenta arriba para llevar el control privado por servicio.'
            }
          />
        </Card>
      ) : (
        <>
          {/* Tabla escritorio */}
          <Card className="hidden overflow-hidden border-base-600 bg-base-800 md:block">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-base-600 bg-base-900/70 text-[11px] uppercase tracking-wider text-slate-400">
                  <tr>
                    <th className="px-4 py-3">Servicio / Etiqueta</th>
                    <th className="px-4 py-3">Correo y Contraseña</th>
                    <th className="px-4 py-3">Notas</th>
                    <th className="px-4 py-3">Estado</th>
                    <th className="px-4 py-3 text-right">Acciones</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-base-700/70">
                  {items.map((item) => {
                    const revealed = Boolean(revealedIds[item.id]);
                    const meta = statusMeta(item);
                    const normalizedStatus = item.status === 'delivered' ? 'in_use' : item.status;

                    return (
                      <tr key={item.id} className="align-top transition hover:bg-base-700/30">
                        <td className="px-4 py-3">
                          <div className="font-semibold text-white">{item.serviceName}</div>
                          {item.assignedTo && (
                            <span className="mt-1 inline-block rounded-md border border-base-600 bg-base-900 px-1.5 py-0.5 text-[11px] text-slate-300">
                              {item.assignedTo}
                            </span>
                          )}
                          {item.orderCode && (
                            <div className="mt-1 font-mono text-[10px] text-slate-500">
                              Ref: {item.orderCode}
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-xs text-white">{item.email}</span>
                            <button
                              type="button"
                              title="Copiar correo"
                              onClick={() => handleCopy(item.email, `${item.id}:email`, 'Correo copiado.')}
                              className="rounded p-1 text-slate-400 hover:bg-base-700 hover:text-white"
                            >
                              {copiedKey === `${item.id}:email` ? (
                                <Check className="h-3.5 w-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>

                          <div className="mt-1 flex items-center gap-1.5 text-xs">
                            <span className="font-mono text-slate-300">
                              {revealed ? item.password : '••••••••••'}
                            </span>
                            <button
                              type="button"
                              title={revealed ? 'Ocultar contraseñas' : 'Ver contraseñas'}
                              onClick={() =>
                                setRevealedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                              }
                              className="rounded p-1 text-slate-400 hover:bg-base-700 hover:text-white"
                            >
                              {revealed ? (
                                <EyeOff className="h-3.5 w-3.5" />
                              ) : (
                                <Eye className="h-3.5 w-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              title="Copiar clave"
                              onClick={() =>
                                handleCopy(item.password, `${item.id}:pass`, 'Clave copiada.')
                              }
                              className="rounded p-1 text-slate-400 hover:bg-base-700 hover:text-white"
                            >
                              {copiedKey === `${item.id}:pass` ? (
                                <Check className="h-3.5 w-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>

                          {item.emailPassword && (
                            <div className="mt-0.5 text-[11px] text-slate-400">
                              Correo clave:{' '}
                              <span className="font-mono text-slate-300">
                                {revealed ? item.emailPassword : '••••••••'}
                              </span>
                            </div>
                          )}
                        </td>

                        <td className="max-w-[220px] px-4 py-3 text-xs text-slate-300">
                          <div className="whitespace-pre-wrap break-words">
                            {item.notes || <span className="text-slate-500">—</span>}
                          </div>
                          <div className="mt-1 text-[10px] text-slate-500">
                            {formatDateTime(item.createdAt)}
                          </div>
                        </td>

                        <td className="px-4 py-3">
                          <Badge variant={meta.variant}>{meta.label}</Badge>
                          <div className="mt-1.5">
                            <select
                              aria-label={`Cambiar estado de ${item.email}`}
                              value={normalizedStatus}
                              onChange={(e) =>
                                handleQuickStatus(
                                  item,
                                  e.target.value as 'available' | 'in_use' | 'disabled'
                                )
                              }
                              className="rounded-lg border border-base-600 bg-base-900 px-2 py-1 text-[11px] text-slate-200 focus:border-neon-red focus:outline-none"
                            >
                              <option value="available">Disponible</option>
                              <option value="in_use">En uso</option>
                              <option value="disabled">Inactiva</option>
                            </select>
                          </div>
                        </td>

                        <td className="px-4 py-3">
                          <div className="flex justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              title="Copiar todo"
                              onClick={() =>
                                handleCopy(
                                  buildCopyAllText(item),
                                  `${item.id}:all`,
                                  'Datos completos copiados.'
                                )
                              }
                            >
                              {copiedKey === `${item.id}:all` ? (
                                <Check className="h-3.5 w-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                              <span className="hidden lg:inline">Todo</span>
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              title="Editar"
                              onClick={() => openEdit(item)}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              title="Eliminar"
                              className="text-red-400 hover:bg-red-950/50 hover:text-red-300"
                              onClick={() => setDeleting(item)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>

          {/* Tarjetas móvil */}
          <div className="space-y-3 md:hidden">
            {items.map((item) => {
              const revealed = Boolean(revealedIds[item.id]);
              const meta = statusMeta(item);
              const normalizedStatus = item.status === 'delivered' ? 'in_use' : item.status;

              return (
                <Card key={item.id} className="space-y-3 border-base-600 bg-base-800 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-semibold text-white">{item.serviceName}</p>
                      {item.assignedTo && (
                        <span className="mt-0.5 inline-block rounded border border-base-600 bg-base-900 px-1.5 py-0.5 text-[11px] text-slate-300">
                          {item.assignedTo}
                        </span>
                      )}
                    </div>
                    <Badge variant={meta.variant}>{meta.label}</Badge>
                  </div>

                  <div className="space-y-1.5 rounded-xl border border-base-700 bg-base-900/70 p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-white">{item.email}</span>
                      <button
                        type="button"
                        onClick={() => handleCopy(item.email, `${item.id}:m:email`, 'Correo copiado.')}
                        className="shrink-0 rounded p-1 text-slate-400 hover:bg-base-700 hover:text-white"
                      >
                        {copiedKey === `${item.id}:m:email` ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-slate-300">
                        {revealed ? item.password : '••••••••••'}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            setRevealedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                          }
                          className="rounded p-1 text-slate-400 hover:bg-base-700 hover:text-white"
                        >
                          {revealed ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleCopy(item.password, `${item.id}:m:pass`, 'Clave copiada.')
                          }
                          className="rounded p-1 text-slate-400 hover:bg-base-700 hover:text-white"
                        >
                          {copiedKey === `${item.id}:m:pass` ? (
                            <Check className="h-3.5 w-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>
                    {item.emailPassword && (
                      <p className="text-[11px] text-slate-400">
                        Clave correo:{' '}
                        <span className="font-mono text-slate-300">
                          {revealed ? item.emailPassword : '••••••••'}
                        </span>
                      </p>
                    )}
                  </div>

                  {item.notes && (
                    <p className="whitespace-pre-wrap text-xs text-slate-300">{item.notes}</p>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <select
                      aria-label={`Cambiar estado de ${item.email}`}
                      value={normalizedStatus}
                      onChange={(e) =>
                        handleQuickStatus(
                          item,
                          e.target.value as 'available' | 'in_use' | 'disabled'
                        )
                      }
                      className="rounded-lg border border-base-600 bg-base-900 px-2 py-1 text-xs text-slate-200 focus:border-neon-red focus:outline-none"
                    >
                      <option value="available">Disponible</option>
                      <option value="in_use">En uso</option>
                      <option value="disabled">Inactiva</option>
                    </select>

                    <div className="flex gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          handleCopy(
                            buildCopyAllText(item),
                            `${item.id}:m:all`,
                            'Datos completos copiados.'
                          )
                        }
                      >
                        <Copy className="h-3.5 w-3.5" />
                        Todo
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => openEdit(item)}>
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-red-400 hover:bg-red-950/50"
                        onClick={() => setDeleting(item)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        </>
      )}

      {/* Modal Editar */}
      <Modal
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title="Editar cuenta"
      >
        <form onSubmit={handleSaveEdit} className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">Servicio</label>
            <ServicePicker
              value={editServiceChoice}
              customValue={editCustomService}
              onSelect={setEditServiceChoice}
              onCustomChange={setEditCustomService}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs text-slate-400">Correo *</label>
              <Input
                type="email"
                value={editEmail}
                onChange={(e) => setEditEmail(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Contraseña *</label>
              <Input
                value={editPassword}
                onChange={(e) => setEditPassword(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Clave del correo</label>
              <Input
                value={editEmailPassword}
                onChange={(e) => setEditEmailPassword(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-slate-400">Etiqueta / Uso</label>
              <Input
                placeholder="Mía, Cliente X…"
                value={editAssignedTo}
                onChange={(e) => setEditAssignedTo(e.target.value)}
                maxLength={100}
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs text-slate-400">Estado</label>
            <Select
              value={editStatus}
              onChange={(e) =>
                setEditStatus(e.target.value as 'available' | 'in_use' | 'disabled')
              }
              options={[
                { value: 'available', label: 'Disponible' },
                { value: 'in_use', label: 'En uso' },
                { value: 'disabled', label: 'Inactiva' },
              ]}
            />
          </div>

          <div>
            <label className="mb-1 block text-xs text-slate-400">Notas</label>
            <Textarea
              rows={3}
              value={editNotes}
              onChange={(e) => setEditNotes(e.target.value)}
              maxLength={500}
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setEditing(null)}>
              Cancelar
            </Button>
            <Button type="submit" loading={updateAccount.isPending}>
              Guardar cambios
            </Button>
          </div>
        </form>
      </Modal>

      {/* Confirmar eliminación */}
      <ConfirmDialog
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        onConfirm={handleConfirmDelete}
        title="Eliminar cuenta"
        message={
          deleting
            ? `¿Seguro que deseas eliminar la cuenta ${deleting.serviceName} (${deleting.email}) de tu gestor personal?`
            : ''
        }
        confirmLabel="Eliminar"
        loading={deleteAccount.isPending}
      />
    </div>
  );
}
