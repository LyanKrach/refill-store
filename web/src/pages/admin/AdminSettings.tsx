import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  Coins,
  Landmark,
  Mail,
  Megaphone,
  Percent,
  Plus,
  RefreshCw,
  Save,
  Send,
  Settings2,
  Trash2,
  TrendingUp,
  Zap,
  ChevronRight,
  UserCog,
  LifeBuoy,

} from 'lucide-react';
import toast from 'react-hot-toast';
import {
  useAdminConfig,
  useCheckCentralOneMaintenance,
  useUpdateConfig,
  useSetRate,
  useSetRateAuto,
  useRefreshRate,
  useRateHistory,
  useProvidersStatus,
  useEmailStatus,
  useTelegramChats,
  useTestAlert,
  useTestEmail,
  useChangeAdminEmail,
} from '@/hooks/useAdmin';
import { useAuth } from '@/providers/AuthProvider';
import { useConfig } from '@/providers/ConfigProvider';
import { centralOneReasonLabel } from '@/lib/maintenance';
import { useDocumentTitle } from '@/hooks/useMisc';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input, Select, Switch, Textarea } from '@/components/ui/Field';
import { Badge, FullPageLoader } from '@/components/ui/Feedback';
import { formatBs, formatDateTime, formatUsd } from '@/lib/format';
import { ImageUpload } from '@/components/common/ImageUpload';
import { errorMessage, isImageUrl } from '@/lib/utils';
import type { StoreNotice } from '@/types/models';
import {
  ScrollJourneyPreview,
  ScrollTargetField,
} from '@/components/common/ScrollTargetAdmin';
import { deriveScrollTargetFromManualUrl } from '@/lib/scrollTargets';
import { CentralOnePanel } from './CentralOnePanel';

export function AdminSettings() {
  useDocumentTitle('Panel · Configuración');
  const { isAdmin } = useAuth();
  const { config: livePublicConfig } = useConfig();

  const configQuery = useAdminConfig();
  const updateConfig = useUpdateConfig();
  const checkCentralOne = useCheckCentralOneMaintenance();
  const setRate = useSetRate();
  const setRateAuto = useSetRateAuto();
  const refreshRate = useRefreshRate();
  const rateHistory = useRateHistory();
  const providers = useProvidersStatus();
  const testAlert = useTestAlert();
  const telegramChats = useTelegramChats();
  const emailStatus = useEmailStatus();
  const testEmail = useTestEmail();

  const [rateValue, setRateValue] = useState('');
  const [form, setForm] = useState<Record<string, unknown>>({});

  const config = configQuery.data?.config;

  useEffect(() => {
    if (config) setRateValue(String(config.rate.value));
  }, [config]);

  if (configQuery.isLoading || !config) return <FullPageLoader />;

  /** Mezcla superficial: sólo se manda al backend lo que cambió. */
  const patch = (section: string, values: Record<string, unknown>) => {
    setForm((current) => ({
      ...current,
      [section]: { ...((current[section] as object) ?? {}), ...values },
    }));
  };

  const sectionValue = <T,>(section: string, key: string, fallback: T): T => {
    const local = (form[section] as Record<string, unknown> | undefined)?.[key];
    if (local !== undefined) return local as T;
    return fallback;
  };

  const rootValue = <T,>(key: string, fallback: T): T => {
    const local = form[key];
    if (local !== undefined) return local as T;
    return fallback;
  };

  const save = () => {
    if (Object.keys(form).length === 0) {
      toast('No hay cambios que guardar.');
      return;
    }

    const pendingNotices = (form.announcement as { notices?: unknown } | undefined)?.notices;
    if (Array.isArray(pendingNotices) && pendingNotices.some((notice) =>
      !notice || typeof notice !== 'object' ||
      typeof (notice as StoreNotice).id !== 'string' ||
      !(notice as StoreNotice).text?.trim() ||
      typeof (notice as StoreNotice).active !== 'boolean'
    )) {
      toast.error('Completa el texto principal de cada aviso antes de guardar.');
      return;
    }

    updateConfig.mutate(form, {
      onSuccess: () => {
        toast.success('Configuración guardada.');
        setForm({});
      },
      onError: (error) => toast.error(errorMessage(error)),
    });
  };

  const dirty = Object.keys(form).length > 0;
  const savedNotices = config.announcement.notices ?? [];
  const fallbackNotices: StoreNotice[] = savedNotices.length === 0 && config.announcement.text?.trim()
    ? [{ id: 'legacy-announcement', text: config.announcement.text, active: true }]
    : savedNotices;
  const announcementNotices = sectionValue<StoreNotice[]>(
    'announcement',
    'notices',
    fallbackNotices
  );
  const announcementInterval = sectionValue<number>(
    'announcement',
    'intervalSeconds',
    config.announcement.intervalSeconds ?? 5
  );

  const updateNotice = (index: number, values: Partial<StoreNotice>) => {
    const notices = [...announcementNotices];
    notices[index] = { ...notices[index], ...values };
    patch('announcement', {
      notices,
      text: notices.find((notice) => notice.active && notice.text.trim())?.text ?? '',
    });
  };

  const removeNotice = (index: number) => {
    const notices = announcementNotices.filter((_, current) => current !== index);
    patch('announcement', {
      notices,
      text: notices.find((notice) => notice.active && notice.text.trim())?.text ?? '',
    });
  };

  return (
    <div className="space-y-4 pb-24">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Configuración</h1>
          <p className="text-sm text-slate-400">
            Última edición: {formatDateTime(config.updatedAt ?? null)}
          </p>
        </div>
      </div>

      {/* --- Estado de las integraciones --- */}
      <Card>
        <CardHeader
          title="Integraciones"
          description="Las credenciales viven en Secret Manager, no aquí"
          icon={<Zap className="h-4 w-4" aria-hidden />}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex items-start justify-between gap-3 rounded-xl bg-base-900/60 px-4 py-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-white">Pabilo</p>
              <p className="text-xs text-slate-400">Verificación de Pago Móvil</p>
              {/* Tener la clave cargada no basta: si la cuenta bancaria dejó de
                  existir en Pabilo, todos los pagos se rechazan. */}
              {providers.data?.pabilo.message && (
                <p className="mt-1 text-xs text-red-400">{providers.data.pabilo.message}</p>
              )}
            </div>
            <Badge
              variant={
                !providers.data?.pabilo.configured
                  ? 'danger'
                  : providers.data.pabilo.accountOk
                    ? 'success'
                    : 'danger'
              }
            >
              {!providers.data?.pabilo.configured
                ? 'Falta clave'
                : providers.data.pabilo.accountOk
                  ? 'Operativo'
                  : 'Con problema'}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-base-900/60 px-4 py-3">
            <div>
              <p className="text-sm font-medium text-white">Inefable</p>
              <p className="text-xs text-slate-400">Despacho automático</p>
              {/* El saldo es lo primero que hay que mirar cuando las recargas
                  empiezan a fallar: si se agota, fallan todas. */}
              {providers.data?.inefable.balanceUsd !== null &&
                providers.data?.inefable.balanceUsd !== undefined && (
                  <p className="mt-1 text-xs">
                    <span className="text-slate-400">Saldo: </span>
                    <span
                      className={
                        providers.data.inefable.balanceUsd < 5
                          ? 'font-bold text-red-400'
                          : providers.data.inefable.balanceUsd < 20
                            ? 'font-bold text-amber-400'
                            : 'font-bold text-emerald-400'
                      }
                    >
                      {formatUsd(providers.data.inefable.balanceUsd)}
                    </span>
                    {providers.data.inefable.accountName && (
                      <span className="text-slate-500"> · {providers.data.inefable.accountName}</span>
                    )}
                  </p>
                )}
            </div>
            <Badge
              variant={
                !providers.data?.inefable.configured
                  ? 'danger'
                  : providers.data.inefable.reachable
                    ? 'success'
                    : 'warning'
              }
            >
              {!providers.data?.inefable.configured
                ? 'Falta clave'
                : providers.data.inefable.reachable
                  ? 'Conectado'
                  : 'Sin respuesta'}
            </Badge>
          </div>
          {/* FazerCards se retiró: Central One vende el catálogo de la tienda.
              El detalle (saldo retenido, sincronización, webhook) está en su
              tarjeta, más abajo. */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-base-900/60 px-4 py-3">
            <div>
              <p className="text-sm font-medium text-white">Central One</p>
              <p className="text-xs text-slate-400">Catálogo y despacho automático</p>
              {providers.data?.centralone?.balanceUsd !== null &&
                providers.data?.centralone?.balanceUsd !== undefined && (
                  <p className="mt-1 text-xs">
                    <span className="text-slate-400">Saldo: </span>
                    <span
                      className={
                        providers.data.centralone.balanceUsd < 5
                          ? 'font-bold text-red-400'
                          : providers.data.centralone.balanceUsd < 20
                            ? 'font-bold text-amber-400'
                            : 'font-bold text-emerald-400'
                      }
                    >
                      {formatUsd(providers.data.centralone.balanceUsd)}
                    </span>
                  </p>
                )}
              {providers.data?.centralone?.message && (
                <p className="mt-1 text-xs text-red-400">{providers.data.centralone.message}</p>
              )}
            </div>
            <Badge
              variant={
                !providers.data?.centralone?.configured
                  ? 'danger'
                  : providers.data.centralone.reachable
                    ? 'success'
                    : 'warning'
              }
            >
              {!providers.data?.centralone?.configured
                ? 'Falta clave'
                : providers.data.centralone.reachable
                  ? 'Conectado'
                  : 'Sin respuesta'}
            </Badge>
          </div>
        </div>

        {providers.data?.inefable.balanceUsd !== null &&
          providers.data?.inefable.balanceUsd !== undefined &&
          providers.data.inefable.balanceUsd < 20 && (
            <p className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              Saldo bajo en el proveedor. Cuando llegue a cero, todas las recargas automáticas
              fallarán aunque el pago del cliente se verifique correctamente.
            </p>
          )}
        <p className="mt-3 rounded-xl bg-base-900 px-3 py-2 text-xs text-slate-400">
          Para cambiarlas:{' '}
          <code className="text-neon-crimson">firebase functions:secrets:set PABILO_API_KEY</code> y
          vuelve a desplegar las funciones.
        </p>
      </Card>

      <CentralOnePanel isAdmin={isAdmin} status={providers.data?.centralone} />

      {/* --- Tasa --- */}
      <Card>
        <CardHeader
          title="Tasa de cambio"
          description="Determina el monto en bolívares de cada orden"
          icon={<TrendingUp className="h-4 w-4" aria-hidden />}
        />

        <div className="flex flex-wrap items-end gap-3">
          <Input
            label="Bolívares por dólar"
            type="number"
            step="0.01"
            value={rateValue}
            onChange={(event) => setRateValue(event.target.value)}
            containerClassName="max-w-[200px]"
            disabled={!isAdmin}
          />
          <Button
            loading={setRate.isPending}
            disabled={!isAdmin || Number(rateValue) === config.rate.value || !Number(rateValue)}
            onClick={() =>
              setRate.mutate(Number(rateValue), {
                onSuccess: (result) =>
                  toast.success(`Tasa: ${result.previous} → ${result.current}`),
                onError: (error) => toast.error(errorMessage(error)),
              })
            }
          >
            Fijar tasa
          </Button>
          <Button
            variant="secondary"
            loading={refreshRate.isPending}
            disabled={!isAdmin}
            leftIcon={<RefreshCw className="h-4 w-4" aria-hidden />}
            onClick={() =>
              refreshRate.mutate(undefined, {
                // La petición puede salir bien y aun así no actualizar nada (la
                // fuente caída, una variación sospechosa). Pintar eso en verde
                // es lo que hacía creer que la tasa se estaba refrescando sola.
                onSuccess: (result) =>
                  result.updated ? toast.success(result.reason) : toast.error(result.reason),
                onError: (error) => toast.error(errorMessage(error)),
              })
            }
          >
            Traer del BCV
          </Button>
        </div>

        <p className="mt-2 text-xs text-slate-400">
          Actual: <strong className="text-white">{formatBs(config.rate.value)}</strong> ·{' '}
          {config.rate.source === 'auto' ? 'automática' : 'manual'} · actualizada{' '}
          {formatDateTime(config.rate.updatedAt)}
        </p>

        <div className="mt-4 space-y-3 border-t border-base-600 pt-4">
          <Switch
            checked={config.rate.autoRefresh}
            onChange={(autoRefresh) =>
              setRateAuto.mutate(
                { autoRefresh },
                {
                  onSuccess: () =>
                    toast.success(
                      autoRefresh
                        ? 'Auto-refresco activado (cada hora).'
                        : 'Auto-refresco desactivado.'
                    ),
                }
              )
            }
            disabled={!isAdmin}
            label="Actualizar la tasa automáticamente cada hora"
            description="Consulta la tasa oficial del BCV a través de Pabilo y le suma el margen configurado."
          />

          {config.rate.autoRefresh && (
            <Input
              label="Margen sobre la tasa BCV (%)"
              type="number"
              step="0.1"
              defaultValue={config.rate.markupPercent}
              onBlur={(event) =>
                setRateAuto.mutate({
                  autoRefresh: true,
                  markupPercent: Number(event.target.value),
                })
              }
              containerClassName="max-w-[200px]"
              disabled={!isAdmin}
            />
          )}
        </div>

        {(rateHistory.data?.history.length ?? 0) > 0 && (
          <details className="mt-4">
            <summary className="cursor-pointer text-xs font-semibold text-neon-crimson">
              Ver historial de tasas
            </summary>
            <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto rounded-xl bg-base-900 p-3 text-xs">
              {rateHistory.data!.history.map((entry) => (
                <li key={entry.id} className="flex justify-between gap-3">
                  <span className="text-slate-400">
                    {formatDateTime(entry.createdAt as never)}
                  </span>
                  <span className="tabular text-slate-300">
                    {entry.previous} → <span className="text-white">{entry.value}</span> (
                    {entry.source})
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </Card>

      {/* --- Datos bancarios --- */}
      <Card>
        <CardHeader
          title="Datos del Pago Móvil"
          description="Se muestran al cliente y se congelan en cada orden"
          icon={<Landmark className="h-4 w-4" aria-hidden />}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            label="Código del banco"
            defaultValue={config.bank.code}
            onChange={(event) => patch('bank', { code: event.target.value })}
            disabled={!isAdmin}
          />
          <Input
            label="Nombre del banco"
            defaultValue={config.bank.name}
            onChange={(event) => patch('bank', { name: event.target.value })}
            disabled={!isAdmin}
          />
          <Input
            label="Cédula / RIF"
            defaultValue={config.bank.idNumber}
            onChange={(event) => patch('bank', { idNumber: event.target.value })}
            disabled={!isAdmin}
          />
          <Input
            label="Teléfono"
            defaultValue={config.bank.phone}
            onChange={(event) => patch('bank', { phone: event.target.value })}
            disabled={!isAdmin}
          />
          <Input
            label="Titular"
            defaultValue={config.bank.holder}
            onChange={(event) => patch('bank', { holder: event.target.value })}
            disabled={!isAdmin}
            containerClassName="sm:col-span-2"
          />
        </div>
      </Card>

      {/* --- Transferencia bancaria --- */}
      <Card>
        <CardHeader
          title="Transferencia bancaria"
          description="Se verifica igual que el Pago Móvil: por referencia, con la misma consulta"
          icon={<Landmark className="h-4 w-4" aria-hidden />}
        />

        <Switch
          checked={config.transfer?.enabled ?? false}
          onChange={(enabled) => patch('transfer', { enabled })}
          label="Ofrecer transferencia en el checkout"
          description="El cliente elige entre Pago Móvil y transferencia antes de pagar."
          disabled={!isAdmin}
        />

        <div className="mt-4 grid gap-4 border-t border-base-600 pt-4 sm:grid-cols-2">
          <Input
            label="Código del banco"
            defaultValue={config.transfer?.code ?? ''}
            onChange={(event) => patch('transfer', { code: event.target.value })}
            disabled={!isAdmin}
          />
          <Input
            label="Nombre del banco"
            defaultValue={config.transfer?.name ?? ''}
            onChange={(event) => patch('transfer', { name: event.target.value })}
            disabled={!isAdmin}
          />
          <Input
            label="Número de cuenta"
            defaultValue={config.transfer?.accountNumber ?? ''}
            onChange={(event) => patch('transfer', { accountNumber: event.target.value })}
            hint="20 dígitos. Sin esto la transferencia no se puede activar."
            disabled={!isAdmin}
            containerClassName="sm:col-span-2"
          />
          <Select
            label="Tipo de cuenta"
            value={config.transfer?.accountType ?? 'corriente'}
            onChange={(event) => patch('transfer', { accountType: event.target.value })}
            options={[
              { value: 'corriente', label: 'Corriente' },
              { value: 'ahorro', label: 'Ahorro' },
            ]}
            disabled={!isAdmin}
          />
          <Input
            label="Cédula / RIF"
            defaultValue={config.transfer?.idNumber ?? ''}
            onChange={(event) => patch('transfer', { idNumber: event.target.value })}
            disabled={!isAdmin}
          />
          <Input
            label="Titular"
            defaultValue={config.transfer?.holder ?? ''}
            onChange={(event) => patch('transfer', { holder: event.target.value })}
            disabled={!isAdmin}
            containerClassName="sm:col-span-2"
          />
        </div>
      </Card>

      {/* --- Binance Pay --- */}
      <Card>
        <CardHeader
          title="Binance Pay"
          description="El pago se verifica con la cuenta Binance registrada en Pabilo."
          icon={<Coins className="h-4 w-4" aria-hidden />}
        />
        <Switch
          checked={sectionValue('binancePay', 'enabled', config.binancePay?.enabled ?? false)}
          onChange={(enabled) => patch('binancePay', { enabled })}
          label="Ofrecer Binance Pay en el checkout"
          description="Actívalo cuando confirmes que Pabilo ya recibe los movimientos de esta cuenta."
          disabled={!isAdmin}
        />
        <div className="mt-4 border-t border-base-600 pt-4">
          <Input
            label="ID de Binance Pay"
            value={sectionValue('binancePay', 'payId', config.binancePay?.payId ?? '')}
            onChange={(event) => patch('binancePay', { payId: event.target.value })}
            hint="Este identificador se mostrará al cliente para que envíe el pago."
            disabled={!isAdmin}
          />
        </div>
      </Card>

      {/* --- Canales de Atención y Soporte --- */}
      <Card>
        <CardHeader
          title="Canales de Atención y Soporte"
          description="Configura la atención al cliente vía WhatsApp y Telegram"
          icon={<LifeBuoy className="h-4 w-4" aria-hidden />}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <Select
            label="Canal de atención preferido"
            value={rootValue('supportChannelMode', config.supportChannelMode ?? 'both')}
            onChange={(event) =>
              setForm((curr) => ({
                ...curr,
                supportChannelMode: event.target.value as 'both' | 'whatsapp' | 'telegram',
              }))
            }
            options={[
              { value: 'both', label: 'Ambos (El cliente elige WhatsApp o Telegram)' },
              { value: 'whatsapp', label: 'Solo WhatsApp' },
              { value: 'telegram', label: 'Solo Telegram (Bot de Soporte)' },
            ]}
            hint="Controla qué botones de soporte y entrega manual ve el cliente."
            disabled={!isAdmin}
          />
          <Input
            label="Usuario del Bot de Telegram"
            defaultValue={config.telegramSupportBotUsername ?? 'V2RefillBot'}
            onChange={(event) =>
              setForm((curr) => ({
                ...curr,
                telegramSupportBotUsername: event.target.value.replace(/^@/, '').trim(),
              }))
            }
            placeholder="V2RefillBot"
            hint="Sin @. Bot que atiende consultas de órdenes y FAQs."
            disabled={!isAdmin}
          />
          <Input
            label="Número de WhatsApp para productos manuales"
            defaultValue={config.whatsapp.adminNumber}
            onChange={(event) => patch('whatsapp', { adminNumber: event.target.value })}
            hint="Recibe las órdenes manuales (Categoría B)"
            disabled={!isAdmin}
          />
          <Input
            label="Número de WhatsApp de soporte"
            defaultValue={config.whatsapp.supportNumber}
            onChange={(event) => patch('whatsapp', { supportNumber: event.target.value })}
            hint="Enlace directo al chat de soporte"
            disabled={!isAdmin}
          />
        </div>
      </Card>

      {/* --- Checkout --- */}
      <Card>
        <CardHeader
          title="Checkout"
          description="Reglas del proceso de pago"
          icon={<Settings2 className="h-4 w-4" aria-hidden />}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            label="Minutos para pagar"
            type="number"
            defaultValue={config.checkout.orderExpiryMinutes}
            onChange={(event) =>
              patch('checkout', { orderExpiryMinutes: Number(event.target.value) })
            }
            hint="Pasado ese tiempo la orden expira"
            disabled={!isAdmin}
          />
          {/* Ya no es una tolerancia: pagar de menos se rechaza siempre, sin
              margen. Lo único que decide este número es cuándo un pago de más
              merece un aviso. */}
          <Input
            label="Avisar si pagan de más (%)"
            type="number"
            step="0.1"
            defaultValue={config.checkout.amountTolerancePercent}
            onChange={(event) =>
              patch('checkout', { amountTolerancePercent: Number(event.target.value) })
            }
            hint="Pagar de menos NUNCA se acepta. Esto sólo marca a partir de qué excedente te llega un aviso para devolvérselo al cliente."
            disabled={!isAdmin}
          />
          <Input
            label="Intentos de verificación"
            type="number"
            defaultValue={config.checkout.maxVerifyAttempts}
            onChange={(event) =>
              patch('checkout', { maxVerifyAttempts: Number(event.target.value) })
            }
            disabled={!isAdmin}
          />
          <Input
            label="Órdenes sin pagar por usuario"
            type="number"
            defaultValue={config.checkout.maxOpenOrdersPerUser}
            onChange={(event) =>
              patch('checkout', { maxOpenOrdersPerUser: Number(event.target.value) })
            }
            disabled={!isAdmin}
          />
          <Input
            label="Longitud mínima de referencia"
            type="number"
            defaultValue={config.checkout.referenceMinLength}
            onChange={(event) =>
              patch('checkout', { referenceMinLength: Number(event.target.value) })
            }
            disabled={!isAdmin}
          />
          <Input
            label="Longitud máxima de referencia"
            type="number"
            defaultValue={config.checkout.referenceMaxLength}
            onChange={(event) =>
              patch('checkout', { referenceMaxLength: Number(event.target.value) })
            }
            disabled={!isAdmin}
          />
        </div>

        <div className="mt-4 border-t border-base-600 pt-4">
          <Switch
            checked={sectionValue(
              'checkout',
              'walletEnabled',
              config.checkout.walletEnabled !== false
            )}
            onChange={(walletEnabled) => patch('checkout', { walletEnabled })}
            label="Permitir pagar con RefillCoins"
            description="El cliente puede aplicar sus RefillCoins (1 USD = 1 RC) al total y transferir sólo la diferencia si falta. Si lo apagas, las RefillCoins se siguen acumulando pero no se pueden gastar."
            disabled={!isAdmin}
          />
        </div>
      </Card>

      {/* --- Correos al cliente --- */}
      <Card>
        <CardHeader
          title="Correos al cliente"
          description="Comprobante de cada compra, enviado mediante Resend SMTP (recargasrefillstore.com)"
          icon={<Mail className="h-4 w-4" aria-hidden />}
          action={
            <div className="flex items-center gap-2">
              <Badge
                variant={
                  !emailStatus.data?.configured
                    ? 'danger'
                    : emailStatus.data.reachable
                      ? 'success'
                      : 'danger'
                }
              >
                {!emailStatus.data?.configured
                  ? 'Sin clave'
                  : emailStatus.data.reachable
                    ? 'Operativo'
                    : 'Con problema'}
              </Badge>
              {isAdmin && (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={testEmail.isPending}
                  leftIcon={<Send className="h-4 w-4" aria-hidden />}
                  onClick={() =>
                    testEmail.mutate(
                      { kind: 'delivered' },
                      {
                        onSuccess: (data) =>
                          toast.success(
                            `Factura de prueba enviada a ${data.to} (orden ${data.orderCode}).`,
                            { duration: 7000 }
                          ),
                        onError: (error) => toast.error(errorMessage(error), { duration: 8000 }),
                      }
                    )
                  }
                >
                  Enviarme una prueba
                </Button>
              )}
            </div>
          }
        />

        {emailStatus.data?.message && (
          <p className="mb-3 rounded-xl bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {emailStatus.data.message}
          </p>
        )}

        <Switch
          checked={sectionValue('email', 'enabled', config.email?.enabled !== false)}
          onChange={(enabled) => patch('email', { enabled })}
          label="Enviar comprobantes por correo"
          description="Si lo apagas, el cliente sigue viendo todo en la web pero no recibe nada por correo."
          disabled={!isAdmin}
        />

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Input
            label="Cuenta que envía (From)"
            defaultValue={config.email?.fromAddress ?? ''}
            onChange={(event) => patch('email', { fromAddress: event.target.value.trim() })}
            placeholder="ventas@recargasrefillstore.com"
            hint="Remitente vía Resend SMTP (smtp.resend.com). Su API Key va en RESEND_API_KEY."
            disabled={!isAdmin}
          />
          <Input
            label="Nombre del remitente"
            defaultValue={config.email?.fromName ?? ''}
            onChange={(event) => patch('email', { fromName: event.target.value })}
            placeholder="Refill Store"
            hint="Lo que ve el cliente en su bandeja."
            disabled={!isAdmin}
          />
          <Input
            label="Responder a (Reply-To)"
            defaultValue={config.email?.replyTo ?? ''}
            onChange={(event) => patch('email', { replyTo: event.target.value.trim() })}
            placeholder="soporte@recargasrefillstore.com"
            hint="A dónde llegan las respuestas y reclamos del cliente (soporte@recargasrefillstore.com)."
            disabled={!isAdmin}
            containerClassName="sm:col-span-2"
          />
        </div>

        <div className="mt-4 space-y-3 border-t border-base-600 pt-4">
          <Switch
            checked={sectionValue(
              'email',
              'onPaymentVerified',
              config.email?.onPaymentVerified !== false
            )}
            onChange={(onPaymentVerified) => patch('email', { onPaymentVerified })}
            label="Al verificarse el pago"
            description="«Recibimos tu pago», con el detalle de la compra."
            disabled={!isAdmin}
          />
          <Switch
            checked={sectionValue('email', 'onDelivered', config.email?.onDelivered !== false)}
            onChange={(onDelivered) => patch('email', { onDelivered })}
            label="Al entregarse la recarga"
            description="La factura con todo el detalle. También al completarla tú a mano."
            disabled={!isAdmin}
          />
          <Switch
            checked={sectionValue(
              'email',
              'onDispatchFailed',
              config.email?.onDispatchFailed !== false
            )}
            onChange={(onDispatchFailed) => patch('email', { onDispatchFailed })}
            label="Si la entrega falla"
            description="Le avisa de que ya lo estás resolviendo. Sin esto, se va directo a reclamar por WhatsApp."
            disabled={!isAdmin}
          />
        </div>

        <p className="mt-4 text-xs text-slate-500">
          Enviado a través de Resend SMTP con tu dominio verificado recargasrefillstore.com. La entrega cuenta con firmas SPF, DKIM y DMARC automáticas para llegar siempre a la bandeja de entrada principal.
        </p>
      </Card>

      {/* --- Avisos al equipo --- */}
      <Card>
        <CardHeader
          title="Avisos"
          description="Cómo te enteras cuando algo necesita a una persona"
          icon={<BellRing className="h-4 w-4" aria-hidden />}
          action={
            isAdmin ? (
              <Button
                size="sm"
                variant="secondary"
                loading={testAlert.isPending}
                leftIcon={<Send className="h-4 w-4" aria-hidden />}
                onClick={() =>
                  testAlert.mutate(undefined, {
                    onSuccess: (data) =>
                      toast.success(
                        data.delivery?.telegram === 'sent' || data.delivery?.webhook === 'sent'
                          ? 'Aviso de prueba enviado.'
                          : 'Guardado en el panel, pero no salió por Telegram ni webhook. Revisa los datos y guarda primero los cambios.'
                      ),
                    onError: (error) => toast.error(errorMessage(error)),
                  })
                }
              >
                Probar
              </Button>
            ) : undefined
          }
        />

        <Switch
          checked={sectionValue('alerts', 'enabled', config.alerts?.enabled !== false)}
          onChange={(enabled) => patch('alerts', { enabled })}
          label="Enviar avisos fuera del panel"
          description="Si lo apagas, los avisos se siguen guardando en la sección Avisos pero no se envían por Telegram ni webhook."
          disabled={!isAdmin}
        />

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Input
            label="Chat de Telegram"
            value={sectionValue('alerts', 'telegramChatId', config.alerts?.telegramChatId ?? '')}
            onChange={(event) => patch('alerts', { telegramChatId: event.target.value.trim() })}
            placeholder="123456789"
            hint={
              isAdmin ? (
                <button
                  type="button"
                  onClick={() =>
                    telegramChats.mutate(undefined, {
                      onSuccess: (data) => {
                        if (data.chats.length === 1) {
                          // Un solo chat: se rellena solo, que es el caso normal.
                          patch('alerts', { telegramChatId: data.chats[0].id });
                          toast.success(`Chat detectado: ${data.chats[0].name}. Guarda los cambios.`);
                        } else if (data.chats.length > 1) {
                          toast(
                            `Varios chats: ${data.chats.map((c) => `${c.name} (${c.id})`).join(', ')}`,
                            { duration: 8000 }
                          );
                        } else {
                          toast.error(data.message ?? 'No se encontró ningún chat.', {
                            duration: 8000,
                          });
                        }
                      },
                      onError: (error) => toast.error(errorMessage(error)),
                    })
                  }
                  className="font-semibold text-neon-crimson hover:underline"
                >
                  {telegramChats.isPending ? 'Buscando…' : 'Detectar automáticamente'}
                </button>
              ) : (
                'El token del bot va en el secreto TELEGRAM_BOT_TOKEN.'
              )
            }
            disabled={!isAdmin}
          />
          <Input
            label="Webhook (correo, WhatsApp…)"
            defaultValue={config.alerts?.webhookUrl ?? ''}
            onChange={(event) => patch('alerts', { webhookUrl: event.target.value.trim() })}
            placeholder="https://hook.eu2.make.com/…"
            hint="Recibe el aviso en JSON. Úsalo para enrutarlo a correo o WhatsApp desde Make, Zapier o n8n."
            disabled={!isAdmin}
          />
          <Input
            label="Avisar si el saldo del proveedor baja de (USD)"
            type="number"
            step="1"
            defaultValue={config.alerts?.lowBalanceThresholdUsd ?? 10}
            onChange={(event) =>
              patch('alerts', { lowBalanceThresholdUsd: Number(event.target.value) })
            }
            hint="0 desactiva este aviso."
            disabled={!isAdmin}
          />
        </div>

        <div className="mt-4 space-y-3 border-t border-base-600 pt-4">
          <Switch
            checked={sectionValue(
              'alerts',
              'notifyOnDispatchFailed',
              config.alerts?.notifyOnDispatchFailed !== false
            )}
            onChange={(notifyOnDispatchFailed) => patch('alerts', { notifyOnDispatchFailed })}
            label="Recarga fallida"
            description="El cliente ya pagó y la entrega no salió. Es el aviso más urgente."
            disabled={!isAdmin}
          />
          <Switch
            checked={sectionValue(
              'alerts',
              'notifyOnManualOrder',
              config.alerts?.notifyOnManualOrder !== false
            )}
            onChange={(notifyOnManualOrder) => patch('alerts', { notifyOnManualOrder })}
            label="Producto manual pagado"
            description="Alguien pagó un producto que se entrega por WhatsApp."
            disabled={!isAdmin}
          />
          <Switch
            checked={sectionValue(
              'alerts',
              'notifyOnNewTicket',
              config.alerts?.notifyOnNewTicket !== false
            )}
            onChange={(notifyOnNewTicket) => patch('alerts', { notifyOnNewTicket })}
            label="Consultas de soporte"
            description="Tickets nuevos y respuestas de clientes."
            disabled={!isAdmin}
          />
          <Switch
            checked={sectionValue(
              'alerts',
              'notifyOnPaymentRejected',
              config.alerts?.notifyOnPaymentRejected === true
            )}
            onChange={(notifyOnPaymentRejected) => patch('alerts', { notifyOnPaymentRejected })}
            label="Pagos rechazados"
            description="Suele ser el cliente escribiendo mal la referencia: actívalo sólo si quieres verlos todos."
            disabled={!isAdmin}
          />
        </div>
      </Card>

      {/* --- Precios --- */}
      <Card>
        <CardHeader
          title="Precios"
          description="Margen por defecto y redondeo"
          icon={<Percent className="h-4 w-4" aria-hidden />}
        />
        <div className="grid gap-4 sm:grid-cols-3">
          <Input
            label="Margen por defecto (%)"
            type="number"
            step="0.5"
            defaultValue={config.pricing.defaultMarginPercent}
            onChange={(event) =>
              patch('pricing', { defaultMarginPercent: Number(event.target.value) })
            }
            disabled={!isAdmin}
          />
          <Input
            label="Redondeo en USD"
            type="number"
            step="0.01"
            defaultValue={config.pricing.roundToUsd}
            onChange={(event) => patch('pricing', { roundToUsd: Number(event.target.value) })}
            hint="0.01 = centavos exactos"
            disabled={!isAdmin}
          />
          <Input
            label="Redondeo en Bs"
            type="number"
            step="0.01"
            defaultValue={config.pricing.roundToBs}
            onChange={(event) => patch('pricing', { roundToBs: Number(event.target.value) })}
            disabled={!isAdmin}
          />
        </div>
      </Card>

      {/* --- Funcionalidades --- */}
      <Card>
        <CardHeader
          title="Funcionalidades"
          description="Interruptores para operar la tienda"
          icon={<AlertTriangle className="h-4 w-4" aria-hidden />}
        />
        <div className="space-y-4">
          <Switch
            checked={sectionValue(
              'features',
              'maintenanceMode',
              livePublicConfig?.features.maintenanceMode ?? config.features.maintenanceMode
            )}
            onChange={(maintenanceMode) => patch('features', { maintenanceMode })}
            disabled={!isAdmin}
            label="Modo mantenimiento"
            description="Bloquea toda la tienda pública con pantalla de mantenimiento. El staff mantiene acceso al panel y a la tienda."
          />

          <Switch
            checked={sectionValue(
              'features',
              'autoSyncCentralOneMaintenance',
              config.features.autoSyncCentralOneMaintenance ?? true
            )}
            onChange={(autoSyncCentralOneMaintenance) =>
              patch('features', { autoSyncCentralOneMaintenance })
            }
            disabled={!isAdmin}
            label="Sincronizar con Central One"
            description="Activa y desactiva el modo mantenimiento automáticamente cuando Central One entre o salga de mantenimiento."
          />

          {(() => {
            const liveCo = livePublicConfig?.centralOneMaintenance;
            const savedCo = config.centralOneMaintenance;
            const toMs = (ts: unknown) => {
              if (!ts) return 0;
              if (typeof (ts as { toMillis?: () => number }).toMillis === 'function') {
                return (ts as { toMillis: () => number }).toMillis();
              }
              if (typeof (ts as { _seconds?: number })._seconds === 'number') {
                return (ts as { _seconds: number })._seconds * 1000;
              }
              if (typeof (ts as { seconds?: number }).seconds === 'number') {
                return (ts as { seconds: number }).seconds * 1000;
              }
              return 0;
            };
            const freshestCheckedAt =
              toMs(savedCo?.lastCheckedAt) >= toMs(liveCo?.lastCheckedAt)
                ? savedCo?.lastCheckedAt
                : liveCo?.lastCheckedAt;
            const coState = liveCo
              ? {
                  ...savedCo,
                  ...liveCo,
                  lastCheckedAt: freshestCheckedAt ?? null,
                }
              : savedCo;
            const coActive = Boolean(coState?.active);
            const autoSyncOn = sectionValue(
              'features',
              'autoSyncCentralOneMaintenance',
              config.features.autoSyncCentralOneMaintenance ?? true
            );

            return (
              <div className="rounded-xl border border-base-600/80 bg-base-900/60 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                        Estado en vivo de Central One
                      </span>
                      <Badge variant={coActive ? 'danger' : 'success'}>
                        {coActive ? 'En mantenimiento' : 'Operativo'}
                      </Badge>
                      {!autoSyncOn && (
                        <Badge variant="default">Sincronización pausada</Badge>
                      )}
                    </div>
                    <p className="text-xs text-slate-300">
                      Motivo: {centralOneReasonLabel(coState)}
                      {coState?.httpStatus ? ` · HTTP ${coState.httpStatus}` : ''}
                    </p>
                    <p className="text-xs text-slate-500">
                      Última revisión:{' '}
                      {coState?.lastCheckedAt
                        ? formatDateTime(coState.lastCheckedAt)
                        : 'Pendiente'}
                      {coState?.changedAt
                        ? ` · Último cambio: ${formatDateTime(coState.changedAt)}`
                        : ''}
                    </p>
                    {!coActive && (coState?.consecutiveDown ?? 0) > 0 && (
                      <p className="text-xs text-amber-400">
                        Fallo detectado ({coState?.consecutiveDown}/2 chequeos para activar mantenimiento automático).
                      </p>
                    )}
                    {coActive && (coState?.consecutiveUp ?? 0) > 0 && (
                      <p className="text-xs text-emerald-400">
                        Recuperación parcial ({coState?.consecutiveUp}/2 chequeos sanos para salir de mantenimiento).
                      </p>
                    )}
                  </div>

                  <div className="flex flex-col items-start gap-1 sm:items-end">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={!isAdmin}
                      loading={checkCentralOne.isPending}
                      leftIcon={<RefreshCw className="h-3.5 w-3.5" aria-hidden />}
                      onClick={() => {
                        checkCentralOne.mutate(undefined, {
                          onSuccess: (res) => {
                            // Limpia cualquier edición local sin guardar de `maintenanceMode`
                            // para que el switch refleje en vivo el estado sincronizado y
                            // no lo revierta al guardar otros cambios después.
                            setForm((current) => {
                              const currentFeatures = current.features as
                                | Record<string, unknown>
                                | undefined;
                              if (!currentFeatures || currentFeatures.maintenanceMode === undefined) {
                                return current;
                              }
                              const nextFeatures = { ...currentFeatures };
                              delete nextFeatures.maintenanceMode;
                              const nextForm = { ...current };
                              if (Object.keys(nextFeatures).length === 0) {
                                delete nextForm.features;
                              } else {
                                nextForm.features = nextFeatures;
                              }
                              return nextForm;
                            });

                            if (res.probeOutcome === 'down_transient') {
                              toast(
                                `Fallo temporal consultando Central One (${centralOneReasonLabel(res.state)}). Se conserva el estado actual.`,
                                { icon: '⚠️' }
                              );
                            } else if (res.state.active) {
                              toast.error(
                                `Central One en mantenimiento (${centralOneReasonLabel(res.state)}). Modo mantenimiento activado.`
                              );
                            } else {
                              toast.success(
                                'Central One operativo. Modo mantenimiento desactivado.'
                              );
                            }
                          },
                          onError: (error) => toast.error(errorMessage(error)),
                        });
                      }}
                    >
                      Verificar ahora
                    </Button>
                    <p className="text-[11px] text-slate-500">
                      Consulta en vivo y sincroniza el modo mantenimiento.
                    </p>
                  </div>
                </div>
              </div>
            );
          })()}

          <Switch
            checked={sectionValue(
              'features',
              'autoDispatchEnabled',
              config.features.autoDispatchEnabled
            )}
            onChange={(autoDispatchEnabled) => patch('features', { autoDispatchEnabled })}
            disabled={!isAdmin}
            label="Despacho automático"
            description="Si lo apagas, los pagos se verifican pero las recargas quedan pendientes de acción manual."
          />
          <Switch
            checked={sectionValue(
              'features',
              'manualProductsEnabled',
              config.features.manualProductsEnabled
            )}
            onChange={(manualProductsEnabled) => patch('features', { manualProductsEnabled })}
            disabled={!isAdmin}
            label="Productos manuales"
            description="Permite comprar los productos que se entregan por WhatsApp."
          />
          <Switch
            checked={sectionValue('features', 'couponsEnabled', config.features.couponsEnabled)}
            onChange={(couponsEnabled) => patch('features', { couponsEnabled })}
            disabled={!isAdmin}
            label="Cupones"
          />
          <Switch
            checked={sectionValue('features', 'referralsEnabled', config.features.referralsEnabled)}
            onChange={(referralsEnabled) => patch('features', { referralsEnabled })}
            disabled={!isAdmin}
            label="Programa de referidos"
          />

          <Textarea
            label="Mensaje de mantenimiento"
            value={sectionValue(
              'features',
              'maintenanceMessage',
              config.features.maintenanceMessage
            )}
            onChange={(event) => patch('features', { maintenanceMessage: event.target.value })}
            rows={2}
            disabled={!isAdmin}
          />
        </div>
      </Card>

      {/* --- Anuncio --- */}
      <Card>
        <CardHeader
          title="Avisos dinámicos"
          description="Barra superior rotativa visible para todos"
          icon={<Megaphone className="h-4 w-4" aria-hidden />}
        />
        <div className="space-y-4">
          <Switch
            checked={sectionValue('announcement', 'enabled', config.announcement.enabled)}
            onChange={(enabled) => patch('announcement', { enabled })}
            disabled={!isAdmin}
            label="Mostrar barra superior"
          />
          <Input
            label="Intervalo de rotación (s)"
            type="number"
            min={2}
            max={60}
            value={announcementInterval}
            onChange={(event) => patch('announcement', {
              intervalSeconds: Math.min(60, Math.max(2, Number(event.target.value) || 2)),
            })}
            hint="Cada cuánto cambia el aviso."
            containerClassName="max-w-[150px]"
            disabled={!isAdmin}
          />

          <div className="space-y-3">
            <p className="text-sm font-medium">Avisos</p>
            {announcementNotices.map((notice, index) => (
              <div key={notice.id} className="relative flex flex-col gap-3 rounded-lg border border-base-600 bg-base-900/50 p-4 pt-12">
                <div className="absolute right-3 top-2 flex items-center gap-2">
                  <Switch
                    checked={notice.active}
                    onChange={(active) => updateNotice(index, { active })}
                    disabled={!isAdmin}
                    label="Activo"
                  />
                  <Button
                    variant="danger"
                    size="icon"
                    onClick={() => removeNotice(index)}
                    disabled={!isAdmin}
                    aria-label={`Eliminar aviso ${index + 1}`}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </Button>
                </div>

                <div className="space-y-2.5">
                  <div className="relative flex min-h-[40px] w-full flex-wrap items-center justify-center gap-1.5 overflow-hidden rounded-lg border border-neon-red/20 bg-gradient-to-r from-base-900 via-base-800 to-base-900 px-4 py-2 text-center text-sm text-slate-200 shadow-sm">
                  <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,_var(--tw-gradient-stops))] from-neon-red/10 via-transparent to-transparent" />
                  {notice.iconUrl || (notice.icon && isImageUrl(notice.icon)) ? (
                    <img
                      src={notice.iconUrl || notice.icon}
                      alt=""
                      className="inline-block h-5 w-auto max-w-[28px] object-contain shrink-0 rounded-sm"
                    />
                  ) : notice.icon ? (
                    <span aria-hidden="true">{notice.icon}</span>
                  ) : null}
                  {notice.badge && (
                    <span className="rounded bg-neon-red/20 px-1.5 py-0.5 text-[10px] font-bold tracking-wider text-neon-crimson border border-neon-red/30">
                      {notice.badge}
                    </span>
                  )}
                  <span>{notice.text || 'Ej: 🔥 Promoción especial'} {notice.highlightText && <strong className="text-neon-crimson font-semibold">{notice.highlightText}</strong>}</span>
                  {notice.linkText && <span className="ml-1 inline-flex items-center gap-0.5 font-medium text-neon-crimson underline underline-offset-2 hover:text-white transition-colors">{notice.linkText} <ChevronRight className="h-3 w-3" aria-hidden /></span>}
                </div>

                <ScrollJourneyPreview
                  ctaLabel={notice.linkText || notice.highlightText || notice.text}
                  url={notice.linkUrl}
                  scrollTarget={notice.scrollTarget}
                  fallbackCtaLabel="Enlace del aviso"
                />
                </div>

                <div className="mt-2 grid gap-4 sm:grid-cols-2">
                  <Input label="Texto principal" value={notice.text} maxLength={200} onChange={(event) => updateNotice(index, { text: event.target.value })} placeholder="Ej: 🔥 Promoción especial" disabled={!isAdmin} />
                  <Input label="Texto destacado (opcional)" value={notice.highlightText || ''} maxLength={120} onChange={(event) => updateNotice(index, { highlightText: event.target.value })} placeholder="Ej: 50% de descuento" disabled={!isAdmin} />
                  <Input label="Etiqueta / Badge (opcional)" value={notice.badge || ''} maxLength={40} onChange={(event) => updateNotice(index, { badge: event.target.value })} placeholder="Ej: NUEVO" disabled={!isAdmin} />
                  <Input label="Texto enlace (opcional)" value={notice.linkText || ''} maxLength={60} onChange={(event) => updateNotice(index, { linkText: event.target.value })} placeholder="Ej: Ver promoción" disabled={!isAdmin} />
                  <div className="sm:col-span-2">
                    <ImageUpload
                      label="Icono / Imagen (opcional)"
                      value={notice.iconUrl || notice.icon || ''}
                      onChange={(iconValue) => updateNotice(index, {
                        icon: iconValue,
                        iconUrl: isImageUrl(iconValue) ? iconValue : undefined,
                      })}
                      folder="banners"
                      hint="Puedes subir una imagen (ej. logo de WhatsApp o icono), pegar una URL directa o un emoji corto como 🔥."
                      disabled={!isAdmin}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <Input
                      label="URL destino (opcional)"
                      value={notice.linkUrl || ''}
                      maxLength={500}
                      onChange={(event) => {
                        const nextUrl = event.target.value;
                        updateNotice(index, {
                          linkUrl: nextUrl,
                          scrollTarget: deriveScrollTargetFromManualUrl(nextUrl),
                        });
                      }}
                      placeholder="Ej: /cuenta#telefono, /familia/topup o https://..."
                      disabled={!isAdmin}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <ScrollTargetField
                      url={notice.linkUrl || ''}
                      scrollTarget={notice.scrollTarget}
                      onChange={({ url, scrollTarget }) =>
                        updateNotice(index, {
                          linkUrl: url,
                          scrollTarget,
                        })
                      }
                      disabled={!isAdmin}
                    />
                  </div>
                </div>
              </div>
            ))}

            <Button
              variant="outline"
              onClick={() => patch('announcement', {
                notices: [...announcementNotices, {
                  id: crypto.randomUUID(), text: '', active: true,
                }],
              })}
              disabled={!isAdmin || announcementNotices.length >= 20}
              className="w-full"
            >
              <Plus className="mr-2 h-4 w-4" aria-hidden /> Agregar aviso
            </Button>
          </div>
        </div>
      </Card>

      {isAdmin && <AdminAccountEmailCard />}

      {/* --- Identidad --- */}
      <Card>
        <CardHeader title="Identidad y contacto" />
        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            label="Nombre de la tienda"
            defaultValue={config.storeName}
            onChange={(event) => setForm((current) => ({ ...current, storeName: event.target.value }))}
            disabled={!isAdmin}
          />
          <Input
            label="Eslogan"
            defaultValue={config.tagline}
            onChange={(event) => setForm((current) => ({ ...current, tagline: event.target.value }))}
            disabled={!isAdmin}
          />
          <Input
            label="Correo de contacto (Atención al cliente)"
            defaultValue={config.contact.email}
            placeholder="soporte@recargasrefillstore.com"
            hint="Correo visible en el footer y soporte para clientes (soporte@recargasrefillstore.com)."
            onChange={(event) => patch('contact', { email: event.target.value })}
            disabled={!isAdmin}
          />
          <Input
            label="Instagram"
            defaultValue={config.contact.instagram}
            onChange={(event) => patch('contact', { instagram: event.target.value })}
            placeholder="@refillstore"
            disabled={!isAdmin}
          />
        </div>
      </Card>

      {isAdmin && (
        <div className="safe-bottom fixed inset-x-0 bottom-0 z-40 border-t border-base-600 bg-base-900/95 p-3 backdrop-blur lg:left-60">
          <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
            <p className="text-xs text-slate-400">
              {dirty ? 'Tienes cambios sin guardar' : 'Todo guardado'}
            </p>
            <Button
              disabled={!dirty}
              loading={updateConfig.isPending}
              leftIcon={<Save className="h-4 w-4" aria-hidden />}
              onClick={save}
            >
              Guardar configuración
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Correo con el que entra el administrador.
 *
 * Es a donde llegan los enlaces para restablecer la contraseña, así que tiene
 * que ser un buzón real. Al cambiarlo se cierra la sesión para volver a entrar
 * con el correo nuevo.
 */
function AdminAccountEmailCard() {
  const { user, signOut } = useAuth();
  const changeEmail = useChangeAdminEmail();
  const [email, setEmail] = useState('');
  const next = email.trim().toLowerCase();
  const valid = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(next) && next !== user?.email?.toLowerCase();

  const submit = () => {
    changeEmail.mutate(next, {
      onSuccess: async () => {
        toast.success('Correo actualizado. Entra de nuevo con el correo nuevo.', { duration: 6000 });
        setEmail('');
        await signOut();
      },
      onError: (error) => toast.error(errorMessage(error), { duration: 6000 }),
    });
  };

  return (
    <Card>
      <CardHeader
        title="Cuenta del administrador"
        description="Correo con el que entras al panel. A él llegan los enlaces para restablecer la contraseña."
        icon={<UserCog className="h-5 w-5" aria-hidden />}
      />
      <p className="mb-3 text-sm text-slate-300">
        Correo actual: <span className="font-mono text-white">{user?.email ?? '—'}</span>
      </p>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <Input
          label="Nuevo correo"
          type="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          placeholder="correo@ejemplo.com"
          containerClassName="flex-1"
        />
        <Button disabled={!valid} loading={changeEmail.isPending} onClick={submit}>
          Cambiar correo
        </Button>
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Por seguridad, sólo se puede cambiar en los 15 minutos siguientes a iniciar sesión.
      </p>
    </Card>
  );
}
