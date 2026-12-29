import { useState } from 'react';
import { Layers, Plus, Check, X, Pencil } from 'lucide-react';
import toast from 'react-hot-toast';
import { useAdminProviders, useCreateProvider, useUpdateProvider } from '@/hooks/useAdmin';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Feedback';
import { errorMessage } from '@/lib/utils';
import type { ProviderRecord } from '@/types/models';

interface ProvidersModalProps {
  open: boolean;
  onClose: () => void;
}

export function ProvidersModal({ open, onClose }: ProvidersModalProps) {
  const providersQuery = useAdminProviders();
  const createProvider = useCreateProvider();
  const updateProvider = useUpdateProvider();

  const [newName, setNewName] = useState('');
  const [newNotes, setNewNotes] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editNotes, setEditNotes] = useState('');

  const list = providersQuery.data?.providers ?? [];

  const handleCreate = () => {
    const name = newName.trim();
    if (name.length < 2) {
      toast.error('Escribe un nombre de al menos 2 caracteres.');
      return;
    }
    createProvider.mutate(
      { name, notes: newNotes.trim() || null },
      {
        onSuccess: (res) => {
          toast.success(`Proveedor "${res.provider.name}" creado.`);
          setNewName('');
          setNewNotes('');
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  const startEdit = (provider: ProviderRecord) => {
    setEditingId(provider.id);
    setEditName(provider.name);
    setEditNotes(provider.notes ?? '');
  };

  const saveEdit = (provider: ProviderRecord) => {
    const name = editName.trim();
    if (name.length < 2) {
      toast.error('El nombre debe tener al menos 2 caracteres.');
      return;
    }
    updateProvider.mutate(
      { id: provider.id, data: { name, notes: editNotes.trim() || null } },
      {
        onSuccess: () => {
          toast.success('Proveedor actualizado.');
          setEditingId(null);
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  const toggleActive = (provider: ProviderRecord) => {
    updateProvider.mutate(
      { id: provider.id, data: { active: !provider.active } },
      {
        onSuccess: () => {
          toast.success(provider.active ? 'Proveedor desactivado.' : 'Proveedor activado.');
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  return (
    <Modal open={open} onClose={onClose} title="Proveedores" size="md">
      <div className="space-y-4">
        <div className="rounded-xl border border-base-700 bg-base-900/60 p-3">
          <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-400">
            <Layers className="h-3.5 w-3.5" aria-hidden />
            Nuevo proveedor personalizado
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <Input
              label="Nombre"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="Ej: Central One (WA)"
              maxLength={60}
            />
            <Input
              label="Nota interna (opcional)"
              value={newNotes}
              onChange={(event) => setNewNotes(event.target.value)}
              placeholder="Ej: Atención por grupo WA"
              maxLength={300}
            />
          </div>
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <span className="text-xs text-slate-500">
              Modo por defecto: <span className="text-slate-300">Manual</span> (se conserva su nombre real en órdenes).
            </span>
            <Button
              size="sm"
              loading={createProvider.isPending}
              disabled={newName.trim().length < 2}
              leftIcon={<Plus className="h-3.5 w-3.5" aria-hidden />}
              onClick={handleCreate}
            >
              Crear
            </Button>
          </div>
        </div>

        <div className="space-y-2">
          {providersQuery.isLoading ? (
            <p className="py-4 text-center text-xs text-slate-400">Cargando proveedores…</p>
          ) : list.length === 0 ? (
            <p className="py-4 text-center text-xs text-slate-400">Sin proveedores registrados.</p>
          ) : (
            list.map((provider) => {
              const isEditing = editingId === provider.id;
              return (
                <div
                  key={provider.id}
                  className="rounded-xl border border-base-700 bg-base-800/70 px-3 py-2.5"
                >
                  {isEditing ? (
                    <div className="space-y-2">
                      <div className="grid gap-2 sm:grid-cols-2">
                        <Input
                          label="Nombre"
                          value={editName}
                          onChange={(event) => setEditName(event.target.value)}
                          maxLength={60}
                        />
                        <Input
                          label="Nota interna"
                          value={editNotes}
                          onChange={(event) => setEditNotes(event.target.value)}
                          maxLength={300}
                        />
                      </div>
                      <div className="flex justify-end gap-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          leftIcon={<X className="h-3.5 w-3.5" aria-hidden />}
                          onClick={() => setEditingId(null)}
                        >
                          Cancelar
                        </Button>
                        <Button
                          size="sm"
                          loading={updateProvider.isPending}
                          leftIcon={<Check className="h-3.5 w-3.5" aria-hidden />}
                          onClick={() => saveEdit(provider)}
                        >
                          Guardar
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-semibold text-white">{provider.name}</span>
                          {provider.builtIn ? (
                            <Badge variant="brand">Base</Badge>
                          ) : (
                            <Badge variant="info">Personalizado</Badge>
                          )}
                          <Badge variant={provider.active ? 'success' : 'danger'}>
                            {provider.active ? 'Activo' : 'Inactivo'}
                          </Badge>
                        </div>
                        <p className="mt-0.5 font-mono text-xs text-slate-500">
                          {provider.id} ·{' '}
                          {provider.dispatchMode === 'api_central_one' ? 'API Central One' : 'Despacho manual'}
                          {provider.notes ? ` · ${provider.notes}` : ''}
                        </p>
                      </div>

                      {!provider.builtIn && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => startEdit(provider)}
                            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-base-700 hover:text-white"
                            aria-label={`Renombrar ${provider.name}`}
                          >
                            <Pencil className="h-3.5 w-3.5" aria-hidden />
                          </button>
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={updateProvider.isPending}
                            onClick={() => toggleActive(provider)}
                          >
                            {provider.active ? 'Desactivar' : 'Activar'}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </Modal>
  );
}
