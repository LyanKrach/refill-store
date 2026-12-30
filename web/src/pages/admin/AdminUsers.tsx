import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  Ban,
  Bell,
  ChevronLeft,
  CheckCircle2,
  Clock,
  Copy,
  MessageCircle,
  Phone,
  Search,
  ShieldBan,
  ShieldCheck,
  Sparkles,
  Users as UsersIcon,
  Coins,
  XCircle,
} from 'lucide-react';
import toast from 'react-hot-toast';
import {
  useAdminUsers,
  useAdminUser,
  useSetUserRole,
  useBanUser,
  useAdjustWallet,
  useAdminUserWallet,
  useNotifyUser,
  useAdminCreator,
  useSaveCreator,
  useRegistrationRequests,
  useApproveRegistrationRequest,
  useRejectRegistrationRequest,
} from '@/hooks/useAdmin';
import { useAuth } from '@/providers/AuthProvider';
import { useDebouncedValue, useDocumentTitle } from '@/hooks/useMisc';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button, ButtonLink } from '@/components/ui/Button';
import { Input, Select, Textarea } from '@/components/ui/Field';
import { Modal, ConfirmDialog } from '@/components/ui/Modal';
import {
  Badge,
  EmptyState,
  ErrorState,
  FullPageLoader,
  OrderStatusBadge,
  Skeleton,
} from '@/components/ui/Feedback';
import { LoadMore } from '@/components/common/LoadMore';
import { ROUTES } from '@/lib/constants';
import {
  TIER_META,
  formatBs,
  formatDateTime,
  formatOrderPrimaryUsd,
  formatRelative,
  formatUsd,
  formatRefillCoins,
  isUsdPaymentMethod,
} from '@/lib/format';
import { shortOrderItem } from '@/lib/orderItem';
import { normalizePhone } from '@/lib/phone';
import { copyToClipboard, errorMessage, initials } from '@/lib/utils';
import type { UserProfile } from '@/types/models';

function resolveUserPhone(profile: Pick<UserProfile, 'phone' | 'phoneNormalized'>): {
  display: string | null;
  waUrl: string | null;
} {
  const display = (profile.phoneNormalized || profile.phone || '').trim() || null;
  if (!display || display.includes('@')) return { display: null, waUrl: null };
  const e164 = normalizePhone(display);
  const digits = e164.replace(/\D/g, '');
  return {
    display,
    waUrl: digits.length >= 7 ? `https://wa.me/${digits}` : null,
  };
}

export function AdminUsers() {
  useDocumentTitle('Panel · Usuarios');
  const { isAdmin } = useAuth();
  const [tab, setTab] = useState<'users' | 'pending'>('users');
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const [sort, setSort] = useState<'recent' | 'spent' | 'orders'>('recent');
  const debounced = useDebouncedValue(search, 400);

  const searching = debounced.trim().length > 0;

  const users = useAdminUsers({
    search: debounced.trim() || undefined,
    role: role || undefined,
    sort,
    limit: 50,
  });

  const pendingQuery = useRegistrationRequests('pending');
  const approveReq = useApproveRegistrationRequest();
  const rejectReq = useRejectRegistrationRequest();

  const list = users.items;
  const pendingList = pendingQuery.data?.requests ?? [];
  const pendingCount = pendingQuery.data?.pendingCount ?? 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Usuarios</h1>
          <p className="text-sm text-slate-400">
            {tab === 'users'
              ? users.total !== null
                ? `${users.total} usuario(s)`
                : `${list.length} usuario(s)`
              : `${pendingCount} solicitud(es) pendiente(s)`}
          </p>
        </div>

        {isAdmin && (
          <div className="inline-flex rounded-xl border border-base-700 bg-base-800 p-1">
            <button
              type="button"
              onClick={() => setTab('users')}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                tab === 'users' ? 'bg-neon-red text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Usuarios
            </button>
            <button
              type="button"
              onClick={() => setTab('pending')}
              className={`inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                tab === 'pending' ? 'bg-neon-red text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Pendientes de aprobación
              {pendingCount > 0 && (
                <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[11px] font-bold text-amber-300">
                  {pendingCount}
                </span>
              )}
            </button>
          </div>
        )}
      </div>

      {tab === 'pending' && isAdmin ? (
        pendingQuery.isLoading ? (
          <div className="space-y-2">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-24 rounded-2xl" />
            ))}
          </div>
        ) : pendingList.length === 0 ? (
          <EmptyState
            icon={<Clock className="h-7 w-7" aria-hidden />}
            title="Sin solicitudes pendientes"
            description="No hay cuentas no-Gmail esperando aprobación."
          />
        ) : (
          <Card className="divide-y divide-base-700 p-0">
            {pendingList.map((item) => {
              const busy = approveReq.isPending || rejectReq.isPending;
              return (
                <div
                  key={item.id}
                  className="flex flex-col justify-between gap-3 px-4 py-3.5 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-semibold text-white">
                        {item.email}
                      </span>
                      <Badge variant="warning">
                        {item.source === 'auth_bypass' ? 'Auth directo' : 'Formulario web'}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
                      {item.displayName && <span>Nombre: {item.displayName}</span>}
                      <span>Teléfono: {item.phone ?? 'No indicado'}</span>
                      <span>IP: {item.ip ?? 'Desconocida'}</span>
                      <span>Fecha: {formatDateTime(item.createdAt)}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        approveReq.mutate(item.id, {
                          onSuccess: () => toast.success(`Cuenta aprobada: ${item.email}`),
                          onError: (err) => toast.error(errorMessage(err)),
                        })
                      }
                      leftIcon={<CheckCircle2 className="h-3.5 w-3.5" aria-hidden />}
                    >
                      Aprobar
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        rejectReq.mutate(
                          { requestId: item.id, blockIp: false },
                          {
                            onSuccess: () => toast.success(`Solicitud rechazada: ${item.email}`),
                            onError: (err) => toast.error(errorMessage(err)),
                          }
                        )
                      }
                      leftIcon={<XCircle className="h-3.5 w-3.5" aria-hidden />}
                    >
                      Rechazar
                    </Button>
                    {item.ip && (
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() =>
                          rejectReq.mutate(
                            { requestId: item.id, blockIp: true },
                            {
                              onSuccess: () =>
                                toast.success(`Rechazada e IP bloqueada: ${item.ip}`),
                              onError: (err) => toast.error(errorMessage(err)),
                            }
                          )
                        }
                        leftIcon={<ShieldBan className="h-3.5 w-3.5" aria-hidden />}
                      >
                        Rechazar + Bloquear IP
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </Card>
        )
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-[1fr,180px,180px]">
            <Input
              placeholder="Buscar por correo, nombre, teléfono, UID o referido…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              leftIcon={<Search className="h-4 w-4" aria-hidden />}
            />
            <Select
              value={role}
              onChange={(event) => setRole(event.target.value)}
              placeholder="Todos los roles"
              options={[
                { value: 'user', label: 'Clientes' },
                { value: 'staff', label: 'Staff' },
                { value: 'admin', label: 'Administradores' },
              ]}
            />
            {/* La búsqueda devuelve coincidencias sueltas sin paginar: ahí el orden
                del servidor no se aplica y ofrecerlo confundiría. */}
            <Select
              value={sort}
              onChange={(event) => setSort(event.target.value as typeof sort)}
              disabled={searching}
              options={[
                { value: 'recent', label: 'Más recientes' },
                { value: 'spent', label: 'Los que más gastan' },
                { value: 'orders', label: 'Más recargas' },
              ]}
            />
          </div>

          {users.isLoading ? (
            <div className="space-y-2">
              {[0, 1, 2].map((index) => (
                <Skeleton key={index} className="h-20 rounded-2xl" />
              ))}
            </div>
          ) : list.length === 0 ? (
            <EmptyState
              icon={<UsersIcon className="h-7 w-7" aria-hidden />}
              title="Sin usuarios"
              description="No encontramos usuarios con esos criterios."
            />
          ) : (
            <Card className="p-0">
              {list.map((profile) => {
                const { display: phoneDisplay } = resolveUserPhone(profile);
                return (
                  <Link
                    key={profile.uid}
                    to={ROUTES.adminUser(profile.uid)}
                    className="flex items-center gap-3 border-b border-base-700 px-4 py-3 transition last:border-b-0 hover:bg-base-700/40"
                  >
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-base-700 text-xs font-bold text-white">
                      {profile.photoURL ? (
                        <img
                          src={profile.photoURL}
                          alt=""
                          className="h-full w-full object-cover"
                          referrerPolicy="no-referrer"
                        />
                      ) : (
                        initials(profile.displayName)
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-semibold text-white">
                          {profile.displayName ?? 'Sin nombre'}
                        </span>
                        {profile.role !== 'user' && (
                          <Badge variant="brand">
                            {profile.role === 'admin' ? 'Admin' : 'Staff'}
                          </Badge>
                        )}
                        {profile.approvalStatus === 'pending' && (
                          <Badge variant="warning">Pendiente</Badge>
                        )}
                        {profile.approvalStatus === 'rejected' && (
                          <Badge variant="danger">Rechazado</Badge>
                        )}
                        {profile.banned && <Badge variant="danger">Bloqueado</Badge>}
                      </div>
                      <p className="truncate text-xs text-slate-400">{profile.email}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                        {phoneDisplay ? (
                          <>
                            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-300">
                              <Phone className="h-3 w-3 text-slate-400" aria-hidden />
                              {phoneDisplay}
                            </span>
                            {profile.phoneVerified === true ? (
                              <span
                                title={
                                  profile.phoneVerifiedAt
                                    ? `Verificado el ${formatDateTime(profile.phoneVerifiedAt)}`
                                    : 'Verificado por WhatsApp'
                                }
                                className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300"
                              >
                                <CheckCircle2 className="h-3 w-3" aria-hidden />
                                Verificado
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                                Sin verificar
                              </span>
                            )}
                          </>
                        ) : (
                          <span className="text-[11px] text-slate-500">Sin teléfono</span>
                        )}
                      </div>
                    </div>

                    <div className="shrink-0 text-right">
                      <p className="text-sm font-bold tabular text-white">
                        {formatUsd(profile.stats.totalSpentUsd)}
                      </p>
                      <p className="text-xs text-slate-500">
                        {profile.stats.completedOrders} recarga(s)
                      </p>
                    </div>
                  </Link>
                );
              })}
            </Card>
          )}

          <LoadMore
            loaded={list.length}
            total={users.total}
            hasMore={users.hasMore}
            loading={users.isLoadingMore}
            onLoadMore={users.loadMore}
            label="usuarios"
          />
        </>
      )}
    </div>
  );
}

/**
 * Alta y edición del creador, dentro de la ficha del usuario.
 *
 * Va aquí y no en el selector de rol porque ser creador no es un rol: los roles
 * viajan en los claims del token, son excluyentes entre sí (un creador no
 * podría ser staff) y cambiarlos cierra la sesión del usuario. Ajustar una
 * comisión no debería echar a nadie de la aplicación.
 */
function CreatorCard({ profile }: { profile: UserProfile }) {
  const detail = useAdminCreator(profile.uid);
  const save = useSaveCreator(profile.uid);

  const creator = detail.data?.creator;
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [commission, setCommission] = useState('2');
  const [discount, setDiscount] = useState('0');
  const [notes, setNotes] = useState('');

  useEffect(() => {
    if (!creator) return;
    setCode(creator.code);
    setCommission(String(creator.commissionPercent));
    setDiscount(String(creator.discountPercent));
    setNotes(creator.notes ?? '');
  }, [creator]);

  const submit = (active: boolean) => {
    save.mutate(
      {
        code: code.trim(),
        active,
        commissionPercent: Number(commission) || 0,
        discountPercent: Number(discount) || 0,
        notes: notes.trim() || null,
      },
      {
        onSuccess: () => {
          toast.success(active ? 'Creador guardado.' : 'Creador desactivado.');
          setOpen(false);
        },
        onError: (error: unknown) => toast.error(errorMessage(error)),
      }
    );
  };

  return (
    <Card>
      <CardHeader
        title="Creador de contenido"
        description="Le da un código propio y una comisión por cada recarga hecha con él."
      />

      {detail.isLoading ? (
        <Skeleton className="h-16 rounded-xl" />
      ) : creator ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-base-900/60 px-3 py-2.5">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm font-bold text-neon-crimson">
                  {creator.code}
                </span>
                {creator.active ? (
                  <Badge variant="success">Activo</Badge>
                ) : (
                  <Badge variant="danger">Inactivo</Badge>
                )}
              </div>
              <p className="mt-0.5 text-xs text-slate-400">
                {creator.commissionPercent}% de comisión
                {creator.discountPercent > 0 && ` · ${creator.discountPercent}% al comprador`}
              </p>
            </div>

            <div className="text-right">
              <p className="text-sm font-bold tabular text-amber-300">
                {formatUsd(creator.stats?.pendingUsd ?? 0)}
              </p>
              <p className="text-xs text-slate-500">por pagar</p>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
              Editar
            </Button>
            <ButtonLink size="sm" variant="secondary" to={ROUTES.adminCreator(profile.uid)}>
              Ver comisiones
            </ButtonLink>
          </div>
        </div>
      ) : (
        <Button
          size="sm"
          leftIcon={<Sparkles className="h-4 w-4" aria-hidden />}
          onClick={() => {
            // Sugerencia a partir del nombre: es lo que su audiencia va a
            // teclear. El administrador puede cambiarlo antes de guardar.
            setCode(
              (profile.displayName ?? '')
                .toUpperCase()
                .replace(/[^A-Z0-9]/g, '')
                .slice(0, 12) || 'CREADOR'
            );
            setOpen(true);
          }}
        >
          Hacer creador
        </Button>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title="Creador de contenido">
        <div className="space-y-3">
          <Input
            label="Código"
            value={code}
            onChange={(event) => setCode(event.target.value.toUpperCase().slice(0, 24))}
            hint="Lo que su audiencia escribe al comprar. Entre 3 y 24 caracteres."
          />
          <div className="grid grid-cols-2 gap-3">
            <Input
              label="Comisión (%)"
              type="number"
              min={0}
              max={30}
              step="0.5"
              value={commission}
              onChange={(event) => setCommission(event.target.value)}
              hint="Lo que gana el creador"
            />
            <Input
              label="Descuento (%)"
              type="number"
              min={0}
              max={30}
              step="0.5"
              value={discount}
              onChange={(event) => setDiscount(event.target.value)}
              hint="Lo que ahorra el comprador"
            />
          </div>
          <Textarea
            label="Notas (opcional)"
            value={notes}
            onChange={(event) => setNotes(event.target.value.slice(0, 300))}
            rows={2}
          />

          <div className="flex gap-2">
            <Button fullWidth loading={save.isPending} onClick={() => submit(true)}>
              Guardar
            </Button>
            {creator?.active && (
              <Button
                variant="danger"
                loading={save.isPending}
                onClick={() => submit(false)}
              >
                Desactivar
              </Button>
            )}
          </div>
        </div>
      </Modal>
    </Card>
  );
}

export function AdminUserDetail() {
  const { uid } = useParams<{ uid: string }>();
  const { isAdmin, user: currentUser } = useAuth();
  const { data, isLoading, error } = useAdminUser(uid);
  const wallet = useAdminUserWallet(uid);

  const setRole = useSetUserRole();
  const banUser = useBanUser();
  const adjustWallet = useAdjustWallet();
  const notifyUser = useNotifyUser();

  const [banOpen, setBanOpen] = useState(false);
  const [banReason, setBanReason] = useState('');
  const [walletOpen, setWalletOpen] = useState(false);
  const [delta, setDelta] = useState('');
  const [walletReason, setWalletReason] = useState('');
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [notifyTitle, setNotifyTitle] = useState('');
  const [notifyBody, setNotifyBody] = useState('');

  useDocumentTitle(data ? `Usuario ${data.profile.displayName ?? ''}` : 'Usuario');

  if (isLoading) return <FullPageLoader />;
  if (error || !data) return <ErrorState title="Usuario no encontrado" />;

  const { profile, orders, inferredOrderPhone } = data;
  const tier = TIER_META[profile.tier];
  const isSelf = currentUser?.uid === profile.uid;
  const profilePhone = resolveUserPhone(profile);
  const inferredPhone =
    !profilePhone.display && inferredOrderPhone
      ? resolveUserPhone({ phone: inferredOrderPhone, phoneNormalized: inferredOrderPhone })
      : null;
  const isInferredPhone = Boolean(!profilePhone.display && inferredPhone?.display);
  const activePhone = profilePhone.display ? profilePhone : inferredPhone;

  return (
    <div className="space-y-4">
      <Link
        to={ROUTES.adminUsers}
        className="inline-flex items-center gap-1 text-sm text-slate-400 transition hover:text-white"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden />
        Usuarios
      </Link>

      <Card>
        <div className="flex flex-wrap items-start gap-4">
          <span className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-2xl bg-base-700 text-lg font-bold text-white">
            {profile.photoURL ? (
              <img
                src={profile.photoURL}
                alt=""
                className="h-full w-full object-cover"
                referrerPolicy="no-referrer"
              />
            ) : (
              initials(profile.displayName)
            )}
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-bold text-white">
                {profile.displayName ?? 'Sin nombre'}
              </h1>
              <Badge variant="brand">
                {tier.icon} {tier.label}
              </Badge>
              {profile.role !== 'user' && (
                <Badge variant="info">{profile.role === 'admin' ? 'Admin' : 'Staff'}</Badge>
              )}
              {profile.banned && <Badge variant="danger">Bloqueado</Badge>}
            </div>
            <p className="mt-0.5 text-sm text-slate-400">{profile.email}</p>
            <p className="mt-0.5 font-mono text-xs text-slate-500">
              {profile.uid} · {profile.referralCode}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              {profilePhone.display ? (
                <>
                  <span className="inline-flex items-center gap-1.5 font-mono text-xs text-slate-200">
                    <Phone className="h-3.5 w-3.5 text-slate-400" aria-hidden />
                    {profilePhone.display}
                  </span>
                  {profile.phoneVerified === true ? (
                    <span
                      title={
                        profile.phoneVerifiedAt
                          ? `Verificado el ${formatDateTime(profile.phoneVerifiedAt)}`
                          : 'Verificado por WhatsApp'
                      }
                      className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300"
                    >
                      <CheckCircle2 className="h-3 w-3" aria-hidden />
                      Verificado por WhatsApp
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                      Sin verificar
                    </span>
                  )}
                </>
              ) : isInferredPhone && inferredPhone?.display ? (
                <>
                  <span className="inline-flex items-center gap-1.5 font-mono text-xs text-slate-200">
                    <Phone className="h-3.5 w-3.5 text-slate-400" aria-hidden />
                    {inferredPhone.display}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full border border-slate-500/30 bg-slate-500/15 px-2 py-0.5 text-[11px] font-medium text-slate-300">
                    De última orden (no vinculado)
                  </span>
                </>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-xs text-slate-500">
                  <Phone className="h-3.5 w-3.5 text-slate-500" aria-hidden />
                  Sin teléfono registrado
                </span>
              )}
            </div>
            {profile.banned && profile.bannedReason && (
              <p className="mt-2 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300">
                Motivo: {profile.bannedReason}
              </p>
            )}
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3 border-t border-base-600 pt-4 sm:grid-cols-4">
          <div>
            <p className="text-xs text-slate-400">Gastado</p>
            <p className="text-lg font-bold tabular text-white">
              {formatUsd(profile.stats.totalSpentUsd)}
            </p>
          </div>
          <div>
            <p className="text-xs text-slate-400">Recargas</p>
            <p className="text-lg font-bold tabular text-white">{profile.stats.completedOrders}</p>
          </div>
          <div>
            <p className="text-xs text-slate-400">RefillCoins</p>
            <p className="text-lg font-bold tabular text-amber-400">
              {formatRefillCoins(profile.walletBalanceUsd)}
            </p>
          </div>
          <div>
            <p className="text-xs text-slate-400">Referidos</p>
            <p className="text-lg font-bold tabular text-white">{profile.referralCount}</p>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-2 border-t border-base-600 pt-4">
          {activePhone?.display && (
            <>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Copy className="h-4 w-4" aria-hidden />}
                onClick={async () => {
                  const copied = await copyToClipboard(activePhone.display!);
                  if (copied) toast.success('Teléfono copiado');
                  else toast.error('No se pudo copiar el teléfono');
                }}
              >
                Copiar
              </Button>
              {activePhone.waUrl && (
                <a
                  href={activePhone.waUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/25"
                >
                  <MessageCircle className="h-4 w-4" aria-hidden />
                  WhatsApp
                </a>
              )}
            </>
          )}

          <Button
            size="sm"
            variant="secondary"
            leftIcon={<Bell className="h-4 w-4" aria-hidden />}
            onClick={() => setNotifyOpen(true)}
          >
            Notificar
          </Button>

          {isAdmin && (
            <>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Coins className="h-4 w-4" aria-hidden />}
                onClick={() => setWalletOpen(true)}
              >
                Ajustar RefillCoins
              </Button>

              <Select
                value={profile.role}
                onChange={(event) =>
                  setRole.mutate(
                    {
                      uid: profile.uid,
                      role: event.target.value as 'user' | 'staff' | 'admin',
                    },
                    {
                      onSuccess: () =>
                        toast.success('Rol actualizado. El usuario debe volver a entrar.'),
                      onError: (mutationError) => toast.error(errorMessage(mutationError)),
                    }
                  )
                }
                disabled={isSelf || setRole.isPending}
                options={[
                  { value: 'user', label: 'Cliente' },
                  { value: 'staff', label: 'Staff' },
                  { value: 'admin', label: 'Administrador' },
                ]}
                containerClassName="w-44"
                className="py-2"
              />

              {!isSelf && (
                <Button
                  size="sm"
                  variant={profile.banned ? 'success' : 'danger'}
                  leftIcon={
                    profile.banned ? (
                      <ShieldCheck className="h-4 w-4" aria-hidden />
                    ) : (
                      <Ban className="h-4 w-4" aria-hidden />
                    )
                  }
                  onClick={() => {
                    if (profile.banned) {
                      banUser.mutate(
                        { uid: profile.uid, banned: false },
                        { onSuccess: () => toast.success('Usuario desbloqueado.') }
                      );
                    } else {
                      setBanOpen(true);
                    }
                  }}
                >
                  {profile.banned ? 'Desbloquear' : 'Bloquear'}
                </Button>
              )}
            </>
          )}
        </div>
      </Card>

      {isAdmin && <CreatorCard profile={profile} />}

      {/* Movimientos del saldo: sin este libro, un reembolso y un error de
          dedo son indistinguibles cuando el cliente reclama. */}
      <Card>
        <CardHeader
          title="Movimientos de RefillCoins"
          description={`RefillCoins actuales: ${formatRefillCoins(wallet.data?.balanceUsd ?? profile.walletBalanceUsd)} (1 USD = 1 RC)`}
        />
        {wallet.isLoading ? (
          <Skeleton className="h-20 rounded-xl" />
        ) : (wallet.data?.transactions.length ?? 0) === 0 ? (
          <EmptyState title="Sin movimientos" className="py-8" />
        ) : (
          <ul className="divide-y divide-base-700">
            {wallet.data?.transactions.map((item) => (
              <li key={item.id} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-white">{item.reason}</p>
                  <p className="text-xs text-slate-500">
                    {formatDateTime(item.createdAt)}
                    {item.orderCode && (
                      <>
                        {' · '}
                        <span className="font-mono">{item.orderCode}</span>
                      </>
                    )}
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <p
                    className={
                      item.type === 'credit'
                        ? 'text-sm font-bold tabular text-amber-400'
                        : 'text-sm font-bold tabular text-slate-300'
                    }
                  >
                    {item.type === 'credit' ? '+' : '−'}
                    {formatRefillCoins(item.amountUsd)}
                  </p>
                  <p className="text-xs tabular text-slate-500">
                    {formatRefillCoins(item.balanceAfterUsd)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardHeader title="Órdenes recientes" description={`${orders.length} mostradas`} />
        {orders.length === 0 ? (
          <EmptyState title="Sin órdenes" className="py-8" />
        ) : (
          <ul className="space-y-2">
            {orders.map((order) => (
              <li key={order.id}>
                <Link
                  to={ROUTES.adminOrder(order.id)}
                  className="flex items-center justify-between gap-3 rounded-xl bg-base-900/60 px-3 py-2.5 transition hover:bg-base-700/60"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm text-white">{shortOrderItem(order)}</p>
                    <p className="text-xs text-slate-500">
                      <span className="font-mono">{order.code}</span> ·{' '}
                      {formatRelative(order.createdAt)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-xs tabular text-slate-400">
                      {isUsdPaymentMethod(order)
                        ? formatOrderPrimaryUsd(order)
                        : order.pricing.totalBs > 0
                          ? formatBs(order.pricing.totalBs)
                          : 'RefillCoins'}
                    </span>
                    <OrderStatusBadge status={order.status} showPulse={false} />
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardHeader title="Datos de la cuenta" />
        <dl className="space-y-2 text-sm">
          <div className="flex justify-between gap-3">
            <dt className="text-slate-400">Registrado</dt>
            <dd className="text-white">{formatDateTime(profile.createdAt)}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-slate-400">Último acceso</dt>
            <dd className="text-white">{formatDateTime(profile.lastLoginAt)}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-slate-400">Teléfono</dt>
            <dd className="text-right font-mono text-white">
              {profilePhone.display ? (
                profilePhone.display
              ) : isInferredPhone && inferredPhone?.display ? (
                <>
                  {inferredPhone.display}{' '}
                  <span className="font-sans text-xs text-slate-400">(de última orden, no vinculado)</span>
                </>
              ) : (
                '—'
              )}
            </dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-slate-400">Puntos</dt>
            <dd className="tabular text-white">{profile.points}</dd>
          </div>
        </dl>
      </Card>

      <ConfirmDialog
        open={banOpen}
        onClose={() => setBanOpen(false)}
        onConfirm={() =>
          banUser.mutate(
            { uid: profile.uid, banned: true, reason: banReason.trim() || undefined },
            {
              onSuccess: () => {
                toast.success('Usuario bloqueado.');
                setBanOpen(false);
              },
              onError: (mutationError) => toast.error(errorMessage(mutationError)),
            }
          )
        }
        title="Bloquear usuario"
        message={
          <div className="space-y-3">
            <p>
              No podrá iniciar sesión ni crear órdenes. Sus sesiones activas se cierran de
              inmediato.
            </p>
            <Input
              placeholder="Motivo (opcional)"
              value={banReason}
              onChange={(event) => setBanReason(event.target.value)}
            />
          </div>
        }
        confirmLabel="Bloquear"
        destructive
        loading={banUser.isPending}
      />

      <Modal
        open={walletOpen}
        onClose={() => setWalletOpen(false)}
        title="Ajustar RefillCoins"
        description={`RefillCoins actuales: ${formatRefillCoins(profile.walletBalanceUsd)} (1 USD = 1 RC)`}
        size="sm"
      >
        <div className="space-y-4">
          <Input
            label="Monto en RefillCoins / USD"
            type="number"
            step="0.01"
            value={delta}
            onChange={(event) => setDelta(event.target.value)}
            hint="1 USD = 1 RC. Usa un número negativo para descontar."
          />
          <Input
            label="Motivo"
            value={walletReason}
            onChange={(event) => setWalletReason(event.target.value)}
            placeholder="Ej: compensación por orden fallida"
            required
          />
          <Button
            fullWidth
            loading={adjustWallet.isPending}
            disabled={!delta || walletReason.trim().length < 3}
            onClick={() =>
              adjustWallet.mutate(
                {
                  uid: profile.uid,
                  deltaUsd: Number(delta),
                  reason: walletReason.trim(),
                },
                {
                  onSuccess: () => {
                    toast.success('RefillCoins actualizadas.');
                    setWalletOpen(false);
                    setDelta('');
                    setWalletReason('');
                  },
                  onError: (mutationError) => toast.error(errorMessage(mutationError)),
                }
              )
            }
          >
            Aplicar ajuste
          </Button>
        </div>
      </Modal>

      <Modal
        open={notifyOpen}
        onClose={() => setNotifyOpen(false)}
        title="Enviar notificación"
        size="sm"
      >
        <div className="space-y-4">
          <Input
            label="Título"
            value={notifyTitle}
            onChange={(event) => setNotifyTitle(event.target.value.slice(0, 80))}
          />
          <Textarea
            label="Mensaje"
            value={notifyBody}
            onChange={(event) => setNotifyBody(event.target.value.slice(0, 300))}
            rows={3}
          />
          <Button
            fullWidth
            loading={notifyUser.isPending}
            disabled={notifyTitle.trim().length < 2 || notifyBody.trim().length < 2}
            onClick={() =>
              notifyUser.mutate(
                { uid: profile.uid, title: notifyTitle.trim(), body: notifyBody.trim() },
                {
                  onSuccess: () => {
                    toast.success('Notificación enviada.');
                    setNotifyOpen(false);
                    setNotifyTitle('');
                    setNotifyBody('');
                  },
                  onError: (mutationError) => toast.error(errorMessage(mutationError)),
                }
              )
            }
          >
            Enviar
          </Button>
        </div>
      </Modal>
    </div>
  );
}
