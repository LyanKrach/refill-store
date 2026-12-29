import { useState } from 'react';
import { AlertTriangle, BellRing, CheckCircle2, Info, Send, Smartphone, User, Users, XCircle } from 'lucide-react';
import toast from 'react-hot-toast';
import { Card, CardHeader } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input, Textarea } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { useDocumentTitle } from '@/hooks/useMisc';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/utils';

const TITLE_LIMIT = 60;
const BODY_LIMIT = 220;
const LINK_LIMIT = 500;
const TARGET_LIMIT = 180;

type PushMode = 'broadcast' | 'user';

interface PushResponse {
  mode: PushMode;
  totalTokens: number;
  sentCount: number;
  failedCount: number;
  cleanedTokens: number;
  errorCodes?: Record<string, number>;
  targetUser?: {
    uid: string;
    email: string | null;
    displayName: string | null;
    phone: string | null;
  };
}

function getPushOutcome(res: PushResponse): 'success' | 'partial' | 'failed' | 'no_tokens' {
  if (res.totalTokens === 0) return 'no_tokens';
  if (res.sentCount === 0) return 'failed';
  if (res.failedCount > 0) return 'partial';
  return 'success';
}

function formatErrorCodes(errorCodes?: Record<string, number>): string {
  if (!errorCodes) return '';
  const entries = Object.entries(errorCodes).filter(([, count]) => count > 0);
  if (entries.length === 0) return '';
  return entries.map(([code, count]) => `${code} (${count})`).join(', ');
}

const QUICK_DESTINATIONS = [
  { label: '▶️ Google Play (Actualizar App)', value: 'https://play.google.com/store/apps/details?id=com.refillstore.app' },
  { label: '🎮 Recargas', value: '/familia/topup' },
  { label: '🎁 Gift Cards', value: '/familia/gift_card' },
  { label: '👛 RefillCoins', value: '/cuenta/saldo' },
] as const;

function isValidPushTarget(value: string): boolean {
  if (!value) return true;
  if (value.startsWith('/') && !value.startsWith('//')) return true;

  const lower = value.toLowerCase();
  if (
    !lower.startsWith('https://') &&
    !lower.startsWith('http://') &&
    !lower.startsWith('market://') &&
    !lower.startsWith('whatsapp://') &&
    !lower.startsWith('tg://')
  ) {
    return false;
  }

  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    if (parsed.protocol === 'market:' || parsed.protocol === 'whatsapp:' || parsed.protocol === 'tg:') {
      const prefix = `${parsed.protocol}//`;
      return value.length > prefix.length && Boolean(parsed.hostname || parsed.pathname || parsed.search);
    }
    return false;
  } catch {
    return false;
  }
}

export function AdminPushNotifications() {
  useDocumentTitle('Panel · Notificaciones push');
  const [mode, setMode] = useState<PushMode>('broadcast');
  const [target, setTarget] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [link, setLink] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<PushResponse | null>(null);

  const cleanTarget = target.trim();
  const cleanTitle = title.trim();
  const cleanBody = body.trim();
  const cleanLink = link.trim();
  const valid = cleanTitle.length >= 3
    && cleanTitle.length <= TITLE_LIMIT
    && cleanBody.length >= 3
    && cleanBody.length <= BODY_LIMIT
    && cleanLink.length <= LINK_LIMIT
    && isValidPushTarget(cleanLink)
    && (mode === 'broadcast' || (cleanTarget.length >= 3 && cleanTarget.length <= TARGET_LIMIT));

  const sendPush = async () => {
    setSending(true);
    try {
      const response = await api.post<PushResponse>('/admin/notifications/push', {
        mode,
        target: mode === 'user' ? cleanTarget : null,
        title: cleanTitle,
        body: cleanBody,
        route: cleanLink || null,
        link: cleanLink || null,
      });
      setConfirmOpen(false);
      setResult(response);
      setTitle('');
      setBody('');
      setLink('');
      if (mode === 'user') setTarget('');
      const outcome = getPushOutcome(response);
      if (outcome === 'success') {
        toast.success(`Enviado: ${response.sentCount}/${response.totalTokens} tokens.`);
      } else if (outcome === 'partial') {
        toast(`Entrega parcial: ${response.sentCount}/${response.totalTokens} enviados, ${response.failedCount} fallidos.`, {
          icon: '⚠️',
        });
      } else if (outcome === 'failed') {
        toast.error(`Falló el envío a los ${response.totalTokens} tokens activos.`);
      } else {
        toast(
          mode === 'user'
            ? 'Notificación guardada in-app (el cliente no tiene tokens push activos).'
            : 'No había tokens push activos para enviar.',
          { icon: 'ℹ️' }
        );
      }
    } catch (error) {
      toast.error(errorMessage(error, 'No se pudo enviar la notificación.'));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-neon-red/15 text-neon-crimson">
          <BellRing className="h-5 w-5" aria-hidden />
        </div>
        <div>
          <h1 className="text-2xl font-bold">Notificaciones push</h1>
          <p className="text-sm text-slate-400">Envía avisos a todos los usuarios o a un cliente específico por UID, correo o teléfono.</p>
        </div>
      </div>

      {result && (() => {
        const outcome = getPushOutcome(result);
        const errorSummary = formatErrorCodes(result.errorCodes);
        const styles = outcome === 'success'
          ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-200'
          : outcome === 'partial'
            ? 'border-amber-500/30 bg-amber-500/10 text-amber-200'
            : outcome === 'failed'
              ? 'border-red-500/30 bg-red-500/10 text-red-200'
              : 'border-slate-500/30 bg-slate-500/10 text-slate-200';
        const heading = outcome === 'success'
          ? result.mode === 'user'
            ? `Envío completado para ${result.targetUser?.displayName || result.targetUser?.email || result.targetUser?.uid}`
            : 'Envío broadcast completado'
          : outcome === 'partial'
            ? 'Envío completado con fallos parciales'
            : outcome === 'failed'
              ? 'Falló el envío push'
              : result.mode === 'user'
                ? 'Guardada in-app (sin dispositivos push activos)'
                : 'Sin dispositivos push activos';
        const Icon = outcome === 'success'
          ? CheckCircle2
          : outcome === 'partial'
            ? AlertTriangle
            : outcome === 'failed'
              ? XCircle
              : Info;
        return (
          <div role="status" className={`flex items-start gap-3 rounded-xl border p-4 text-sm ${styles}`}>
            <Icon className="mt-0.5 h-5 w-5 shrink-0" aria-hidden />
            <div className="space-y-1">
              <p className="font-semibold">{heading}</p>
              <p className="opacity-90 tabular">
                Entregadas a FCM: <strong>{result.sentCount}</strong> / <strong>{result.totalTokens}</strong> tokens
                {result.failedCount > 0 ? ` · Fallidas: ${result.failedCount}` : ''}
                {result.cleanedTokens > 0 ? ` · Tokens inválidos limpiados: ${result.cleanedTokens}` : ''}
              </p>
              {errorSummary && (
                <p className="text-xs opacity-90 break-words">
                  Códigos de error FCM: <span className="font-mono">{errorSummary}</span>
                </p>
              )}
            </div>
          </div>
        );
      })()}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(18rem,0.85fr)]">
        <Card>
          <CardHeader
            title="Redacta el aviso"
            description={
              mode === 'broadcast'
                ? 'Se enviará en lotes a todos los tokens FCM activos.'
                : 'Se enviará al cliente seleccionado (push + notificación in-app).'
            }
            icon={<Send className="h-4 w-4" aria-hidden />}
          />

          <div className="space-y-4">
            <div>
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-slate-400">Audiencia</p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => { setMode('broadcast'); setResult(null); }}
                  className={`flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-medium transition-colors ${
                    mode === 'broadcast'
                      ? 'border-neon-red/60 bg-neon-red/15 text-white'
                      : 'border-base-500 bg-base-900 text-slate-300 hover:border-base-400 hover:text-white'
                  }`}
                >
                  <Users className="h-4 w-4" aria-hidden />
                  Todos (Broadcast)
                </button>
                <button
                  type="button"
                  onClick={() => { setMode('user'); setResult(null); }}
                  className={`flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-sm font-medium transition-colors ${
                    mode === 'user'
                      ? 'border-neon-red/60 bg-neon-red/15 text-white'
                      : 'border-base-500 bg-base-900 text-slate-300 hover:border-base-400 hover:text-white'
                  }`}
                >
                  <User className="h-4 w-4" aria-hidden />
                  Cliente específico
                </button>
              </div>
            </div>

            {mode === 'user' && (
              <Input
                label="Cliente (UID, correo o teléfono)"
                required
                value={target}
                maxLength={TARGET_LIMIT}
                onChange={(event) => { setTarget(event.target.value); setResult(null); }}
                placeholder="cliente@correo.com, 04121234567 o UID"
                hint="Buscaremos primero por UID exacto, y luego por correo electrónico o teléfono venezolano."
              />
            )}

            <Input
              label="Título"
              required
              value={title}
              maxLength={TITLE_LIMIT}
              onChange={(event) => { setTitle(event.target.value); setResult(null); }}
              placeholder="Nueva promoción"
              rightSlot={<span className="text-xs tabular text-slate-500">{title.length}/{TITLE_LIMIT}</span>}
            />
            <Textarea
              label="Mensaje"
              required
              value={body}
              maxLength={BODY_LIMIT}
              onChange={(event) => { setBody(event.target.value); setResult(null); }}
              placeholder="Cuéntales qué hay de nuevo en la tienda…"
              hint={`${body.length}/${BODY_LIMIT} caracteres`}
            />
            <Input
              label="Ruta de la app o enlace externo (opcional)"
              value={link}
              maxLength={LINK_LIMIT}
              onChange={(event) => { setLink(event.target.value); setResult(null); }}
              placeholder="/familia/topup o https://play.google.com/store/apps/details?id=com.refillstore.app"
              hint="Al tocar la notificación, abrirá esta ruta interna (ej. /familia/topup) o enlace externo (ej. Google Play, WhatsApp o web con https://)."
              error={cleanLink && !isValidPushTarget(cleanLink) ? 'Usa una ruta interna (ej. /familia/topup) o un enlace válido con https://, http://, market://, whatsapp:// o tg://.' : null}
            />

            <div className="flex flex-wrap gap-2">
              {QUICK_DESTINATIONS.map((preset) => {
                const active = cleanLink === preset.value;
                return (
                  <button
                    key={preset.value}
                    type="button"
                    onClick={() => { setLink(preset.value); setResult(null); }}
                    className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                      active
                        ? 'border-neon-red/60 bg-neon-red/15 text-white'
                        : 'border-base-500 bg-base-900 text-slate-300 hover:border-base-400 hover:text-white'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <Button
              fullWidth
              leftIcon={<Send className="h-4 w-4" aria-hidden />}
              disabled={!valid}
              onClick={() => setConfirmOpen(true)}
            >
              Revisar y enviar
            </Button>
          </div>
        </Card>

        <div className="space-y-4">
          <Card>
            <CardHeader title="Vista previa" description="Así se verá el aviso en el teléfono." />
            <div className="rounded-2xl border border-base-500 bg-base-900 p-4 shadow-card">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-neon-red/20 text-neon-crimson">
                  <BellRing className="h-5 w-5" aria-hidden />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-slate-300">Refill Store</p>
                    <span className="text-[10px] text-slate-500">ahora</span>
                  </div>
                  <p className="mt-1 break-words text-sm font-bold text-white">{cleanTitle || 'Título de la notificación'}</p>
                  <p className="mt-1 whitespace-pre-wrap break-words text-sm text-slate-300">{cleanBody || 'El mensaje aparecerá aquí.'}</p>
                  {cleanLink && isValidPushTarget(cleanLink) && (
                    <p className="mt-2 truncate text-xs text-neon-crimson">Al tocar: {cleanLink}</p>
                  )}
                </div>
              </div>
            </div>
          </Card>

          <Card className="border border-neon-red/20 bg-neon-red/5">
            <div className="flex items-start gap-3">
              <Smartphone className="mt-0.5 h-5 w-5 shrink-0 text-neon-crimson" aria-hidden />
              <div>
                <h2 className="text-sm font-semibold text-white">¿Quiénes la reciben?</h2>
                <p className="mt-1 text-sm text-slate-400">
                  {mode === 'broadcast'
                    ? 'Todos los dispositivos registrados con notificaciones activas. Los tokens inválidos se limpian automáticamente.'
                    : 'Sólo el cliente encontrado por UID, correo o teléfono. También recibirá el aviso dentro de su cuenta.'}
                </p>
              </div>
            </div>
          </Card>
        </div>
      </div>

      <Modal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title="Confirmar envío"
        description={
          mode === 'broadcast'
            ? 'Se enviará ahora a todos los dispositivos con tokens activos.'
            : `Se enviará ahora al cliente: ${cleanTarget}.`
        }
        size="sm"
        dismissable={!sending}
        footer={(
          <div className="flex w-full gap-2">
            <Button fullWidth variant="secondary" disabled={sending} onClick={() => setConfirmOpen(false)}>
              Volver a editar
            </Button>
            <Button fullWidth loading={sending} leftIcon={<Send className="h-4 w-4" aria-hidden />} onClick={() => void sendPush()}>
              Enviar notificación
            </Button>
          </div>
        )}
      >
        <div className="space-y-3 rounded-xl border border-base-600 bg-base-900 p-4">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Audiencia</p>
            <p className="mt-1 text-sm font-semibold text-white">
              {mode === 'broadcast' ? 'Todos (Broadcast)' : `Cliente: ${cleanTarget}`}
            </p>
          </div>
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Título</p>
            <p className="mt-1 break-words font-semibold text-white">{cleanTitle}</p>
          </div>
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Mensaje</p>
            <p className="mt-1 whitespace-pre-wrap break-words text-sm text-slate-300">{cleanBody}</p>
          </div>
          {cleanLink && (
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Al tocar</p>
              <p className="mt-1 break-all text-sm text-neon-crimson">{cleanLink}</p>
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
}
