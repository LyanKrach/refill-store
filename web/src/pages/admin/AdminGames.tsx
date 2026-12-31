import { useMemo, useState } from 'react';
import { AlertTriangle, Gamepad2, Layers, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { useAdminGames, useAdminProviders, useSaveGame, useDeleteGame, useAdminProducts } from '@/hooks/useAdmin';
import { useAuth } from '@/providers/AuthProvider';
import { useDocumentTitle } from '@/hooks/useMisc';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input, Select, Switch, Textarea } from '@/components/ui/Field';
import { Modal, ConfirmDialog } from '@/components/ui/Modal';
import { Badge, EmptyState, Skeleton } from '@/components/ui/Feedback';
import { CurrencyIcon } from '@/components/common/CurrencyIcon';
import { ImageUpload } from '@/components/common/ImageUpload';
import { ProvidersModal } from '@/pages/admin/ProvidersModal';
import {
  buildProviderMap,
  getProviderLabel,
  getProviderSelectOptions,
  isCentralOneProvider,
  normalizeProviderId,
} from '@/lib/providers';
import { errorMessage } from '@/lib/utils';
import { normalizeCurrencyKey } from '@/lib/currencyVisual';
import { DEFAULT_PLAYER_FIELD, type Game, type PlayerField } from '@/types/models';

interface ExtraCurrencyFormItem {
  key: string;
  label: string;
  imageUrl: string;
  emoji: string;
  keywords: string;
}

interface GameFormState {
  id: string;
  name: string;
  shortName: string;
  apiGameId: string;
  apiGameType: string;
  provider: string;
  providerFamily: Family;
  requiresPlayerData: boolean;
  currencyLabel: string;
  currencyIcon: string;
  currencyIconUrl: string;
  extraCurrencies: ExtraCurrencyFormItem[];
  playerFields: PlayerField[];
  validatesPlayerId: boolean;
  howToFindId: string;
  logoUrl: string;
  coverUrl: string;
  accentColor: string;
  accentColorSecondary: string;
  active: boolean;
  sortOrder: string;
}

type Family = 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia';

const FAMILY_LABEL: Record<Family, string> = {
  topup: 'Recarga',
  gift_card: 'Gift card',
  game_key: 'Game key',
  streaming: 'Streaming',
  ia: 'IA',
};

type Provider = string;

function isCatalogProvider(provider: Provider | undefined): boolean {
  return isCentralOneProvider(provider);
}

/** Por qué la sincronización ocultó un juego, para que el admin no lo reactive a ciegas. */
const HIDDEN_REASON_LABEL: Record<NonNullable<Game['hiddenReason']>, string> = {
  provider_removed: 'Central One ya no lo vende',
  provider_migrated: 'Migrado a Central One',
  out_of_stock: 'Sin paquetes disponibles',
};

/** Plantillas para no tener que escribir a mano los campos más habituales. */
const FIELD_PRESETS: Array<{ id: string; label: string; build: () => PlayerField }> = [
  {
    id: 'zone',
    label: 'Zone ID',
    build: () => ({
      key: 'zoneId',
      label: 'Zone ID',
      pattern: '^\\d{3,6}$',
      help: 'El Zone ID es el número entre paréntesis, de 3 a 6 dígitos.',
      placeholder: 'Ej: 2345',
      type: 'number',
      providerField: 'player_id2',
      required: true,
      sensitive: false,
    }),
  },
  {
    id: 'email',
    label: 'Correo',
    build: () => ({
      key: 'email',
      label: 'Correo de la cuenta',
      pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]{2,}$',
      help: 'Escribe el correo con el que entras al juego.',
      placeholder: 'tucorreo@ejemplo.com',
      type: 'email',
      providerField: null,
      required: true,
      sensitive: false,
    }),
  },
  {
    id: 'password',
    label: 'Contraseña',
    build: () => ({
      key: 'password',
      label: 'Contraseña',
      pattern: '^.{4,60}$',
      help: 'La contraseña de la cuenta a recargar.',
      placeholder: '••••••••',
      type: 'password',
      providerField: null,
      required: true,
      sensitive: true,
    }),
  },
];

const EMPTY: GameFormState = {
  id: '',
  name: '',
  shortName: '',
  apiGameId: '0',
  apiGameType: 'dynamic',
  provider: 'central_one',
  providerFamily: 'topup',
  requiresPlayerData: true,
  currencyLabel: 'Monedas',
  currencyIcon: '🎮',
  currencyIconUrl: '',
  extraCurrencies: [],
  playerFields: [{ ...DEFAULT_PLAYER_FIELD }],
  validatesPlayerId: false,
  howToFindId: '',
  logoUrl: '',
  coverUrl: '',
  accentColor: '#F03030',
  accentColorSecondary: '#3018F0',
  active: true,
  sortOrder: '99',
};

function toForm(game: Game): GameFormState {
  const fields =
    game.playerFields?.length > 0
      ? game.playerFields
      : [
          {
            ...DEFAULT_PLAYER_FIELD,
            label: game.playerIdLabel || DEFAULT_PLAYER_FIELD.label,
            pattern: game.playerIdPattern || DEFAULT_PLAYER_FIELD.pattern,
            help: game.playerIdHelp || DEFAULT_PLAYER_FIELD.help,
          },
        ];

  return {
    id: game.id,
    name: game.name,
    shortName: game.shortName ?? game.name,
    apiGameId: String(game.apiGameId),
    apiGameType: game.apiGameType,
    provider: normalizeProviderId(game.provider ?? 'central_one'),
    providerFamily: game.providerFamily ?? 'topup',
    requiresPlayerData: game.requiresPlayerData !== false,
    currencyLabel: game.currencyLabel,
    currencyIcon: game.currencyIcon ?? '🎮',
    currencyIconUrl: game.currencyIconUrl ?? '',
    extraCurrencies: (game.extraCurrencies ?? []).map((item) => ({
      key: item.key ?? '',
      label: item.label ?? '',
      imageUrl: item.imageUrl ?? '',
      emoji: item.emoji ?? '',
      keywords: Array.isArray(item.keywords) ? item.keywords.join(', ') : '',
    })),
    playerFields: fields.map((field) => ({ ...field })),
    validatesPlayerId: game.validatesPlayerId ?? false,
    howToFindId: (game.howToFindId ?? []).join('\n'),
    logoUrl: game.logoUrl ?? '',
    coverUrl: game.coverUrl ?? '',
    accentColor: game.accentColor || '#F03030',
    accentColorSecondary: game.accentColorSecondary || '#3018F0',
    active: game.active,
    sortOrder: String(game.sortOrder),
  };
}

export function AdminGames() {
  useDocumentTitle('Panel · Juegos');
  const { isAdmin } = useAuth();

  const games = useAdminGames();
  const providersQuery = useAdminProviders(isAdmin);
  const saveGame = useSaveGame();
  const deleteGame = useDeleteGame();

  const providersList = providersQuery.data?.providers;
  const providersMap = useMemo(() => buildProviderMap(providersList), [providersList]);

  const [formOpen, setFormOpen] = useState(false);
  const [providersOpen, setProvidersOpen] = useState(false);
  const [providerFilter, setProviderFilter] = useState('');
  const [iconUploading, setIconUploading] = useState(false);
  const [extraUploading, setExtraUploading] = useState<Record<number, boolean>>({});
  const [editing, setEditing] = useState<Game | null>(null);
  const [form, setForm] = useState<GameFormState>(EMPTY);
  const editingProductsQuery = useAdminProducts(formOpen && editing ? editing.id : undefined);
  const anyExtraUploading = Object.values(extraUploading).some(Boolean);
  const anyIconUploading = iconUploading || anyExtraUploading;
  const [toDelete, setToDelete] = useState<Game | null>(null);
  const toDeleteProducts = useAdminProducts(toDelete?.id);
  const toDeleteCount = toDeleteProducts.data?.products?.length ?? toDelete?.productCount;
  const [search, setSearch] = useState('');

  /** Cambia una propiedad de un campo sin tocar los demás. */
  const patchField = (index: number, patch: Partial<PlayerField>) => {
    setForm({
      ...form,
      playerFields: form.playerFields.map((field, position) =>
        position === index ? { ...field, ...patch } : field
      ),
    });
  };

  const addField = (preset: (typeof FIELD_PRESETS)[number]) => {
    if (form.playerFields.length >= 3) return;
    if (form.playerFields.some((field) => field.key === preset.build().key)) {
      toast.error('Ese campo ya está en el formulario.');
      return;
    }
    setForm({ ...form, playerFields: [...form.playerFields, preset.build()] });
  };

  // El proveedor sólo acepta `player_id` y `player_id2`; el resto de campos
  // existen para las entregas manuales.
  const secondaryTaken = form.playerFields.some(
    (field) => field.providerField === 'player_id2'
  );

  const addExtraCurrency = (preset?: Partial<ExtraCurrencyFormItem>) => {
    const nextKey = normalizeCurrencyKey(preset?.key ?? '');
    if (nextKey && form.extraCurrencies.some((item) => normalizeCurrencyKey(item.key) === nextKey)) {
      toast.error(`La moneda «${nextKey}» ya está agregada.`);
      return;
    }
    setForm({
      ...form,
      extraCurrencies: [
        ...form.extraCurrencies,
        {
          key: nextKey,
          label: preset?.label ?? '',
          imageUrl: preset?.imageUrl ?? '',
          emoji: preset?.emoji ?? '',
          keywords: preset?.keywords ?? '',
        },
      ],
    });
  };

  const patchExtraCurrency = (index: number, patch: Partial<ExtraCurrencyFormItem>) => {
    setForm({
      ...form,
      extraCurrencies: form.extraCurrencies.map((item, position) =>
        position === index ? { ...item, ...patch } : item
      ),
    });
  };

  const removeExtraCurrency = (index: number) => {
    setForm({
      ...form,
      extraCurrencies: form.extraCurrencies.filter((_, position) => position !== index),
    });
    setExtraUploading((prev) => {
      const next: Record<number, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        const idx = Number(k);
        if (idx < index && v) next[idx] = true;
        else if (idx > index && v) next[idx - 1] = true;
      }
      return next;
    });
  };

  const detectedCurrencySuggestions = useMemo(() => {
    if (!editing) return [];
    const mainKey = normalizeCurrencyKey(form.currencyLabel);
    const existingKeys = new Set(form.extraCurrencies.map((c) => normalizeCurrencyKey(c.key)).filter(Boolean));
    const found = new Map<string, ExtraCurrencyFormItem>();
    for (const prod of editingProductsQuery.data?.products ?? []) {
      const rawSub = normalizeCurrencyKey(prod.subcategory);
      if (rawSub && rawSub !== 'special' && rawSub !== mainKey && !existingKeys.has(rawSub) && !found.has(rawSub)) {
        const isWow = rawSub === 'wow';
        found.set(rawSub, {
          key: rawSub,
          label: isWow ? 'Monedas WOW' : rawSub.toUpperCase(),
          imageUrl: '',
          emoji: isWow ? '✨' : '🪙',
          keywords: isWow ? 'wow, monedas wow, wow coins' : rawSub,
        });
      }
      if (!found.has('wow') && !existingKeys.has('wow') && /\bwow\b|world\s+of\s+wonder/i.test(prod.name || '')) {
        found.set('wow', {
          key: 'wow',
          label: 'Monedas WOW',
          imageUrl: '',
          emoji: '✨',
          keywords: 'wow, monedas wow, wow coins',
        });
      }
    }
    return Array.from(found.values());
  }, [editing, editingProductsQuery.data?.products, form.currencyLabel, form.extraCurrencies]);

  const submit = () => {
    const normalizedExtras = [];
    const seenKeys = new Set<string>();
    for (const item of form.extraCurrencies) {
      const key = normalizeCurrencyKey(item.key);
      const label = item.label.trim();
      if (!key) {
        toast.error('Cada moneda adicional debe tener una clave (ej. wow).');
        return;
      }
      if (!label) {
        toast.error(`Indica el nombre visible de la moneda «${key}».`);
        return;
      }
      if (seenKeys.has(key)) {
        toast.error(`La clave de moneda «${key}» está repetida.`);
        return;
      }
      seenKeys.add(key);
      const keywords = item.keywords
        .split(',')
        .map((kw) => kw.trim().toLowerCase())
        .filter(Boolean);
      normalizedExtras.push({
        key,
        label,
        imageUrl: item.imageUrl.trim() || null,
        emoji: item.emoji.trim() || null,
        ...(keywords.length > 0 ? { keywords } : {}),
      });
    }

    const payload: Record<string, unknown> = {
      name: form.name.trim(),
      shortName: form.shortName.trim() || form.name.trim(),
      apiGameId: isCatalogProvider(form.provider) ? form.apiGameId.trim() : Number(form.apiGameId),
      apiGameType: form.apiGameType.trim(),
      ...(editing?.providerSyncedAt ? {} : { provider: form.provider }),
      requiresPlayerData: form.requiresPlayerData,
      currencyLabel: form.currencyLabel.trim(),
      currencyIcon: form.currencyIcon.trim(),
      currencyIconUrl: form.currencyIconUrl.trim(),
      extraCurrencies: normalizedExtras,
      // Gift cards y keys se entregan como código: no le piden nada al comprador.
      playerFields: !form.requiresPlayerData ? [] : form.playerFields.map((field) => ({
        ...field,
        key: field.key.trim(),
        label: field.label.trim(),
        pattern: field.pattern.trim(),
        help: field.help.trim(),
        placeholder: field.placeholder.trim(),
      })),
      validatesPlayerId: form.validatesPlayerId,
      howToFindId: form.howToFindId
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 6),
      logoUrl: form.logoUrl.trim(),
      coverUrl: form.coverUrl.trim(),
      accentColor: form.accentColor,
      accentColorSecondary: form.accentColorSecondary,
      active: form.active,
      sortOrder: Number(form.sortOrder) || 99,
    };

    if (!editing) {
      payload.id = form.id.trim() || undefined;
      if (isCatalogProvider(form.provider)) payload.providerFamily = form.providerFamily;
    }

    saveGame.mutate(
      { id: editing?.id, data: payload },
      {
        onSuccess: () => {
          toast.success(editing ? 'Juego actualizado.' : 'Juego creado.');
          setFormOpen(false);
        },
        onError: (error) => toast.error(errorMessage(error)),
      }
    );
  };

  const list = games.data?.games ?? [];
  const filteredGames = useMemo(() => {
    const term = search.trim().toLocaleLowerCase();
    return list.filter((game) => {
      if (providerFilter && normalizeProviderId(game.provider) !== providerFilter) return false;
      if (!term) return true;
      return `${game.name} ${game.shortName} ${game.id} ${game.apiGameId}`.toLocaleLowerCase().includes(term);
    });
  }, [list, search, providerFilter]);

  const filterProviderOptions = useMemo(
    () => [
      { value: '', label: 'Todos los proveedores' },
      ...Array.from(providersMap.values()).map((p) => ({
        value: p.id,
        label: p.active ? p.name : `${p.name} (Inactivo)`,
      })),
    ],
    [providersMap]
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Catálogo</h1>
          <p className="text-sm text-slate-400">
            Identificadores del proveedor y validación del ID de jugador
          </p>
        </div>

        {isAdmin && (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Layers className="h-4 w-4" aria-hidden />}
              onClick={() => setProvidersOpen(true)}
            >
              Proveedores
            </Button>
            <Button
              size="sm"
              leftIcon={<Plus className="h-4 w-4" aria-hidden />}
              onClick={() => {
                setEditing(null);
                setForm(EMPTY);
                setFormOpen(true);
              }}
            >
              Nuevo juego
            </Button>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <label className="flex h-11 min-w-[220px] flex-1 max-w-xl items-center gap-2 rounded-xl border border-base-600 bg-base-800 px-3 focus-within:border-neon-red/60">
          <Search className="h-4 w-4 text-slate-500" aria-hidden />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value.slice(0, 80))}
            placeholder="Buscar en el catálogo por nombre…"
            className="w-full bg-transparent text-sm text-white outline-none placeholder:text-slate-500"
            aria-label="Buscar en el catálogo"
          />
        </label>
        <Select
          value={providerFilter}
          onChange={(event) => setProviderFilter(event.target.value)}
          options={filterProviderOptions}
          className="h-11 w-52"
          aria-label="Filtrar por proveedor"
        />
      </div>

      {games.isLoading ? (
        <div className="space-y-2">
          {[0, 1].map((index) => (
            <Skeleton key={index} className="h-24 rounded-2xl" />
          ))}
        </div>
      ) : filteredGames.length === 0 ? (
        <EmptyState
          icon={<Gamepad2 className="h-7 w-7" aria-hidden />}
          title={list.length === 0 ? 'Catálogo vacío' : 'No encontramos ese elemento'}
          description={list.length === 0 ? 'Siembra el catálogo desde la sección de Productos o crea un juego manualmente.' : 'Prueba con otro nombre o identificador.'}
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {filteredGames.map((game) => (
            <Card key={game.id}>
              <div className="flex items-start gap-3">
                <span
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-xl"
                  style={{ backgroundColor: `${game.accentColor}25` }}
                  aria-hidden
                >
                  <CurrencyIcon game={game} className="h-7 w-7 text-xl" />
                </span>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="truncate text-sm font-semibold text-white">{game.name}</h2>
                    {!game.active && <Badge variant="danger">Inactivo</Badge>}
                    {game.manual && <Badge variant="info">Manual</Badge>}
                    {isCatalogProvider(game.provider) && game.providerFamily && game.providerFamily !== 'topup' && (
                      <Badge>{FAMILY_LABEL[game.providerFamily]}</Badge>
                    )}
                    {isCentralOneProvider(game.provider) ? (
                      <Badge variant="brand">{getProviderLabel(game.provider, providersMap)}</Badge>
                    ) : game.provider ? (
                      <Badge variant="info">{getProviderLabel(game.provider, providersMap)}</Badge>
                    ) : null}
                    {game.hiddenReason && (
                      <Badge variant="warning">{HIDDEN_REASON_LABEL[game.hiddenReason] ?? game.hiddenReason}</Badge>
                    )}
                    {game.validatesPlayerId === false && (
                      <Badge variant="warning">ID sin validar</Badge>
                    )}
                  </div>
                  <p className="mt-0.5 font-mono text-xs text-slate-500">
                    {getProviderLabel(game.provider, providersMap)} ·{' '}
                    {isCentralOneProvider(game.provider) ? 'familia' : 'game_id'}{' '}
                    {game.apiGameId}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {game.requiresPlayerData === false
                      ? 'Se entrega como código, sin datos del jugador'
                      : `Pide: ${(game.playerFields?.length > 0
                          ? game.playerFields.map((field) => field.label)
                          : [game.playerIdLabel]
                        ).join(' + ')}`}
                  </p>
                </div>

                {isAdmin && (
                  <div className="flex gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setEditing(game);
                        setForm(toForm(game));
                        setFormOpen(true);
                      }}
                      className="rounded-lg p-2 text-slate-400 transition hover:bg-base-700 hover:text-white"
                      aria-label={`Editar ${game.name}`}
                    >
                      <Pencil className="h-4 w-4" aria-hidden />
                    </button>
                    <button
                      type="button"
                      onClick={() => setToDelete(game)}
                      className="rounded-lg p-2 text-slate-500 transition hover:bg-red-500/10 hover:text-red-400"
                      aria-label={`Eliminar ${game.name}`}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </button>
                  </div>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      <Modal
        open={formOpen}
        onClose={() => { if (!anyIconUploading) { setExtraUploading({}); setFormOpen(false); } }}
        title={editing ? `Editar ${editing.name}` : 'Nuevo juego'}
        size="lg"
        footer={
          <Button
            fullWidth
            loading={saveGame.isPending}
            disabled={anyIconUploading || form.name.trim().length < 2}
            onClick={submit}
          >
            {editing ? 'Guardar cambios' : 'Crear juego'}
          </Button>
        }
      >
        <div className="space-y-4">
          {!editing && (
            <Input
              label="Identificador (slug)"
              value={form.id}
              onChange={(event) => setForm({ ...form, id: event.target.value })}
              placeholder="free-fire"
              hint="Se usa en la URL. Si lo dejas vacío se genera del nombre."
            />
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              label="Nombre"
              value={form.name}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
              required
            />
            <Input
              label="Nombre corto"
              value={form.shortName}
              onChange={(event) => setForm({ ...form, shortName: event.target.value })}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <Select
              label="Proveedor"
              value={form.provider}
              disabled={Boolean(editing?.providerSyncedAt)}
              hint={
                editing?.providerSyncedAt
                  ? 'Juego sincronizado automáticamente; el proveedor no se modifica.'
                  : 'Define por dónde se despachan las recargas.'
              }
              onChange={(event) => {
                const provider = event.target.value;
                const providerFamily =
                  isCentralOneProvider(provider) && form.providerFamily === 'game_key' ? 'topup' : form.providerFamily;
                setForm({
                  ...form,
                  provider,
                  providerFamily,
                  apiGameType: isCatalogProvider(provider) ? providerFamily : form.apiGameType,
                  requiresPlayerData: isCatalogProvider(provider) ? providerFamily === 'topup' : true,
                });
              }}
              options={getProviderSelectOptions(providersList, { includeCurrent: editing?.provider })}
            />
            <Input
              label={
                isCentralOneProvider(form.provider)
                  ? 'Familia de Central One'
                  : 'game_id del proveedor'
              }
              type={isCatalogProvider(form.provider) ? 'text' : 'number'}
              value={form.apiGameId}
              onChange={(event) => setForm({ ...form, apiGameId: event.target.value })}
              hint={
                isCentralOneProvider(form.provider)
                  ? 'Referencia de la sincronización (co-familia-región). Cada producto lleva su product_id como package_id.'
                  : 'Identificador de referencia (0 para proveedores manuales o personalizados).'
              }
            />
            {isCatalogProvider(form.provider) ? (
              <Select
                label="Tipo de producto"
                value={form.providerFamily}
                disabled={Boolean(editing)}
                onChange={(event) => {
                  const providerFamily = event.target.value as Family;
                  setForm({
                    ...form,
                    providerFamily,
                    apiGameType: providerFamily,
                    requiresPlayerData: providerFamily === 'topup',
                  });
                }}
                options={[
                  { value: 'topup', label: 'Recarga (pide ID)' },
                  { value: 'gift_card', label: 'Gift card (código)' },
                  ...(isCentralOneProvider(form.provider) && form.providerFamily !== 'game_key'
                    ? []
                    : [{ value: 'game_key', label: 'Game key (código)' }]),
                ]}
                hint={editing ? 'No se cambia después de crear el juego.' : 'Define en qué sección de la tienda aparece.'}
              />
            ) : (
              <Input
                label="game_type"
                value={form.apiGameType}
                onChange={(event) => setForm({ ...form, apiGameType: event.target.value })}
                hint="freefire_id, dynamic…"
              />
            )}
          </div>

          {!editing && (
            <p className="rounded-xl bg-sky-500/10 px-3 py-2 text-xs text-sky-200">
              Los juegos creados aquí quedan marcados como <strong>manuales</strong>: al actualizar o
              sincronizar el catálogo no se modifican ni se borran. Después agrega sus paquetes desde
              Productos.
            </p>
          )}

          <Switch
            checked={form.requiresPlayerData}
            onChange={(requiresPlayerData) => setForm({ ...form, requiresPlayerData })}
            label="Pide datos del jugador"
            description="Apágalo para gift cards o keys que se entregan como código."
          />

          <div className="grid gap-4 sm:grid-cols-3">
            <Input
              label="Nombre de la moneda"
              value={form.currencyLabel}
              onChange={(event) => setForm({ ...form, currencyLabel: event.target.value })}
              placeholder="Diamantes"
            />
            <Input
              label="Emoji de respaldo"
              value={form.currencyIcon}
              onChange={(event) => setForm({ ...form, currencyIcon: event.target.value })}
              placeholder="💎"
              hint="Se usa si no hay imagen."
            />
          </div>

          <ImageUpload
            label="Imagen de la moneda"
            value={form.currencyIconUrl}
            onChange={(currencyIconUrl) => setForm({ ...form, currencyIconUrl })}
            onUploadingChange={setIconUploading}
            folder="monedas"
            hint="Manda sobre el emoji. Se ve junto a la cantidad en cada paquete."
          />

          <div className="rounded-2xl border border-base-600 bg-base-900/50 p-4">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-white">
                  Monedas adicionales (juegos con 2+ monedas)
                </h3>
                <p className="text-xs text-slate-400">
                  La moneda principal sigue siendo el respaldo por defecto. Agrega variantes como{' '}
                  <code className="font-mono">wow</code>, <code className="font-mono">tokens</code> o{' '}
                  <code className="font-mono">crystals</code>.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                leftIcon={<Plus className="h-3.5 w-3.5" aria-hidden />}
                onClick={() => addExtraCurrency()}
              >
                Agregar moneda
              </Button>
            </div>

            {detectedCurrencySuggestions.length > 0 && (
              <div className="mb-3 flex flex-wrap items-center gap-1.5">
                {detectedCurrencySuggestions.map((suggestion) => (
                  <button
                    key={suggestion.key}
                    type="button"
                    onClick={() => addExtraCurrency(suggestion)}
                    className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-200 transition hover:border-amber-400 hover:bg-amber-500/20"
                  >
                    + Detectar: {suggestion.key}
                  </button>
                ))}
              </div>
            )}

            {form.extraCurrencies.length === 0 ? (
              <p className="text-xs text-slate-500">
                Sin monedas adicionales configuradas.
              </p>
            ) : (
              <div className="space-y-3">
                {form.extraCurrencies.map((item, index) => (
                  <div
                    key={index}
                    className="space-y-3 rounded-xl border border-base-600 bg-base-800 p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-slate-300">
                        Moneda #{index + 1}
                        {item.key ? ` · ${item.key}` : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeExtraCurrency(index)}
                        className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-red-300 transition hover:bg-red-500/15"
                        aria-label={`Eliminar moneda ${item.key || index + 1}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                        Quitar moneda
                      </button>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <Input
                        label="Clave / Subcategoría"
                        value={item.key}
                        onChange={(event) =>
                          patchExtraCurrency(index, { key: event.target.value })
                        }
                        placeholder="wow"
                        hint="Coincide con subcategory del producto."
                      />
                      <Input
                        label="Nombre visible"
                        value={item.label}
                        onChange={(event) =>
                          patchExtraCurrency(index, { label: event.target.value })
                        }
                        placeholder="Monedas WOW"
                      />
                    </div>

                    <div className="grid gap-3 sm:grid-cols-3">
                      <div className="sm:col-span-2">
                        <Input
                          label="Palabras clave (opc.)"
                          value={item.keywords}
                          onChange={(event) =>
                            patchExtraCurrency(index, { keywords: event.target.value })
                          }
                          placeholder="wow, monedas wow, wow coins"
                          hint="Separadas por coma para emparejar por nombre."
                        />
                      </div>
                      <Input
                        label="Emoji de respaldo"
                        value={item.emoji}
                        onChange={(event) =>
                          patchExtraCurrency(index, { emoji: event.target.value })
                        }
                        placeholder="✨"
                      />
                    </div>

                    <ImageUpload
                      label="Imagen de la moneda"
                      value={item.imageUrl}
                      onChange={(imageUrl) => patchExtraCurrency(index, { imageUrl })}
                      onUploadingChange={(uploading) =>
                        setExtraUploading((prev) => ({ ...prev, [index]: uploading }))
                      }
                      folder="monedas"
                      hint="Sube el icono o pega una URL."
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* --- Datos que se le piden al comprador --- */}
          {form.requiresPlayerData && (<>
          <div className="rounded-2xl border border-base-600 bg-base-900/50 p-4">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-white">Datos que pide el juego</h3>
                <p className="text-xs text-slate-400">
                  Uno debe ir como <code className="font-mono">player_id</code>. El proveedor
                  acepta un segundo (<code className="font-mono">player_id2</code>, el Zone ID);
                  los demás sólo sirven para entregas manuales.
                </p>
              </div>

              {form.playerFields.length < 3 && (
                <div className="flex flex-wrap gap-1.5">
                  {FIELD_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => addField(preset)}
                      className="rounded-full border border-base-500 px-2.5 py-1 text-xs font-medium text-slate-300 transition hover:border-neon-red hover:text-white"
                    >
                      + {preset.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-3">
              {form.playerFields.map((field, index) => (
                <div key={index} className="rounded-xl border border-base-600 bg-base-800 p-3">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="font-mono text-xs text-slate-500">
                      {field.key || 'sin_clave'}
                    </span>
                    {index > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setForm({
                            ...form,
                            playerFields: form.playerFields.filter((_, i) => i !== index),
                          })
                        }
                        className="rounded-lg p-1 text-slate-500 transition hover:bg-red-500/10 hover:text-red-400"
                        aria-label={`Quitar ${field.label}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      </button>
                    )}
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <Input
                      label="Etiqueta"
                      value={field.label}
                      onChange={(event) => patchField(index, { label: event.target.value })}
                    />
                    <Input
                      label="Clave interna"
                      value={field.key}
                      onChange={(event) =>
                        patchField(index, {
                          key: event.target.value.replace(/[^a-zA-Z0-9_]/g, ''),
                        })
                      }
                      className="font-mono"
                      // En Central One la clave es la de `target_fields`: si cambia,
                      // el despacho manda el dato con un nombre que el proveedor no conoce.
                      disabled={index === 0 || (isCentralOneProvider(form.provider) && Boolean(editing?.providerSyncedAt))}
                      hint={
                        isCentralOneProvider(form.provider) && editing?.providerSyncedAt
                          ? 'La define Central One.'
                          : index === 0
                            ? 'El campo principal no cambia de clave.'
                            : undefined
                      }
                    />
                    <Input
                      label="Patrón de validación"
                      value={field.pattern}
                      onChange={(event) => patchField(index, { pattern: event.target.value })}
                      className="font-mono"
                      hint="Expresión regular."
                    />
                    <Select
                      label="Tipo"
                      value={field.type}
                      onChange={(event) =>
                        patchField(index, { type: event.target.value as PlayerField['type'] })
                      }
                      options={[
                        { value: 'number', label: 'Numérico' },
                        { value: 'text', label: 'Texto' },
                        { value: 'email', label: 'Correo' },
                        { value: 'password', label: 'Contraseña' },
                        // Las listas (servidores, regiones) las declara Central One y la
                        // sincronización las mantiene: no se crean a mano.
                        ...(field.type === 'select' ? [{ value: 'select', label: 'Lista (Central One)' }] : []),
                      ]}
                      hint={
                        field.type === 'select'
                          ? `${field.options?.length ?? 0} opciones; las actualiza la sincronización.`
                          : undefined
                      }
                    />
                    <Input
                      label="Mensaje de ayuda"
                      value={field.help}
                      onChange={(event) => patchField(index, { help: event.target.value })}
                      containerClassName="sm:col-span-2"
                    />
                    <Input
                      label="Texto de ejemplo"
                      value={field.placeholder}
                      onChange={(event) => patchField(index, { placeholder: event.target.value })}
                    />
                    <Select
                      label="Se envía al proveedor como"
                      value={field.providerField ?? 'none'}
                      onChange={(event) =>
                        patchField(index, {
                          providerField:
                            event.target.value === 'none'
                              ? null
                              : (event.target.value as 'player_id' | 'player_id2'),
                        })
                      }
                      options={[
                        { value: 'player_id', label: 'player_id (principal)' },
                        // Sólo se ofrece si nadie más lo ocupa: el proveedor
                        // acepta un único segundo identificador.
                        ...(!secondaryTaken || field.providerField === 'player_id2'
                          ? [{ value: 'player_id2', label: 'player_id2 (Zone ID)' }]
                          : []),
                        { value: 'none', label: 'No se envía (entrega manual)' },
                      ]}
                    />
                  </div>

                  <div className="mt-3 flex flex-wrap gap-4">
                    <Switch
                      checked={field.required}
                      onChange={(required) => patchField(index, { required })}
                      label="Obligatorio"
                    />
                    <Switch
                      checked={field.sensitive}
                      onChange={(sensitive) => patchField(index, { sensitive })}
                      label="Dato sensible"
                      description="No se guarda como acceso rápido ni se muestra en las listas."
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-2xl border border-base-600 bg-base-900/50 p-4">
            <Switch
              checked={form.validatesPlayerId}
              onChange={(validatesPlayerId) => setForm({ ...form, validatesPlayerId })}
              label="El proveedor valida el ID"
              description="Actívalo sólo si el proveedor rechaza un ID inexistente (hoy, únicamente Free Fire). Si está apagado, la tienda pide confirmar los datos antes de cobrar."
            />
            {!form.validatesPlayerId && (
              <p className="mt-3 flex items-start gap-1.5 rounded-xl bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>
                  Con esta opción apagada, una recarga a un ID equivocado se cobra igual y no se
                  puede revertir.
                </span>
              </p>
            )}
          </div>

          <Textarea
            label="Cómo encontrar el ID"
            value={form.howToFindId}
            onChange={(event) => setForm({ ...form, howToFindId: event.target.value })}
            rows={4}
            hint="Un paso por línea (máximo 6)."
          />
          </>)}

          <div className="grid gap-4 sm:grid-cols-2">
            <ImageUpload
              label="Logo del juego"
              value={form.logoUrl}
              onChange={(logoUrl) => setForm({ ...form, logoUrl })}
              folder="juegos"
              hint="Se usa en el selector de juegos."
            />
            <ImageUpload
              label="Portada"
              value={form.coverUrl}
              onChange={(coverUrl) => setForm({ ...form, coverUrl })}
              folder="juegos"
              hint="Imagen grande de la tarjeta en la portada."
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <label className="label-base" htmlFor="accent">
                Color principal
              </label>
              <input
                id="accent"
                type="color"
                value={form.accentColor}
                onChange={(event) => setForm({ ...form, accentColor: event.target.value })}
                className="h-11 w-full cursor-pointer rounded-xl border border-base-600 bg-base-900"
              />
            </div>
            <div>
              <label className="label-base" htmlFor="accent2">
                Color secundario
              </label>
              <input
                id="accent2"
                type="color"
                value={form.accentColorSecondary}
                onChange={(event) => setForm({ ...form, accentColorSecondary: event.target.value })}
                className="h-11 w-full cursor-pointer rounded-xl border border-base-600 bg-base-900"
              />
            </div>
            <Input
              label="Orden"
              type="number"
              value={form.sortOrder}
              onChange={(event) => setForm({ ...form, sortOrder: event.target.value })}
            />
          </div>

          <Switch
            checked={form.active}
            onChange={(active) => setForm({ ...form, active })}
            label="Activo"
            description="Visible en la tienda."
          />
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(toDelete)}
        onClose={() => setToDelete(null)}
        onConfirm={() => {
          if (!toDelete) return;
          deleteGame.mutate(toDelete.id, {
            onSuccess: (res) => {
              const count = res?.deletedProducts;
              const countText = count !== undefined ? `${count} ` : 'sus ';
              toast.success(`Juego "${toDelete.name}" eliminado junto con ${countText}paquetes.`);
              setToDelete(null);
            },
            onError: (error) => toast.error(errorMessage(error)),
          });
        }}
        title="Eliminar juego"
        message={
          toDelete
            ? `Se eliminará "${toDelete.name}" junto con ${
                toDeleteCount !== undefined && toDeleteCount > 0
                  ? `${toDeleteCount} `
                  : 'todos sus '
              }paquetes asociados de forma permanente. Esta acción no se puede deshacer.`
            : ''
        }
        confirmLabel="Eliminar juego y paquetes"
        destructive
        loading={deleteGame.isPending}
      />

      <ProvidersModal open={providersOpen} onClose={() => setProvidersOpen(false)} />
    </div>
  );
}
