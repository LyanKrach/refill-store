import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Loader2,
  MessageCircle,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/utils';
import { useAuth } from '@/providers/AuthProvider';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import type { PhoneLinkStartResponse, PhoneLinkStatusResponse } from '@/types/models';

type LinkModalState = 'idle' | 'starting' | 'waiting' | 'verified' | 'conflict' | 'expired' | 'error';

const POLL_INTERVAL_MS = 2000;

function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export interface WhatsAppPhoneLinkModalProps {
  open: boolean;
  onClose: () => void;
  currentPhone?: string | null;
  isVerified?: boolean;
  onVerified?: (phone: string) => void;
}

export function WhatsAppPhoneLinkModal({
  open,
  onClose,
  currentPhone,
  isVerified = false,
  onVerified,
}: WhatsAppPhoneLinkModalProps) {
  const { refreshProfile } = useAuth();
  const queryClient = useQueryClient();
  const [state, setState] = useState<LinkModalState>('idle');
  const [challenge, setChallenge] = useState<PhoneLinkStartResponse | null>(null);
  const [verifiedPhone, setVerifiedPhone] = useState<string | null>(null);
  const [errorText, setErrorText] = useState('');
  const [remainingMs, setRemainingMs] = useState(5 * 60_000);
  const [copied, setCopied] = useState(false);

  const pollTimerRef = useRef<number | null>(null);
  const countdownTimerRef = useRef<number | null>(null);
  const activeChallengeIdRef = useRef<string | null>(null);
  const pollingInFlightRef = useRef(false);
  const copiedTimerRef = useRef<number | null>(null);

  const stopTimers = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
  }, []);

  const resetModal = useCallback(() => {
    stopTimers();
    activeChallengeIdRef.current = null;
    pollingInFlightRef.current = false;
    setState('idle');
    setChallenge(null);
    setVerifiedPhone(null);
    setErrorText('');
    setRemainingMs(5 * 60_000);
    setCopied(false);
  }, [stopTimers]);

  useEffect(() => {
    if (!open) {
      resetModal();
    }
    return () => {
      stopTimers();
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, [open, resetModal, stopTimers]);

  const checkStatus = useCallback(
    async (challengeId: string) => {
      if (!challengeId || activeChallengeIdRef.current !== challengeId) return;
      if (pollingInFlightRef.current) return;
      pollingInFlightRef.current = true;
      try {
        const res = await api.get<PhoneLinkStatusResponse>(
          `/me/phone/link/status/${encodeURIComponent(challengeId)}`
        );
        if (activeChallengeIdRef.current !== challengeId) return;

        if (res.status === 'verified') {
          stopTimers();
          activeChallengeIdRef.current = null;
          const phone = res.phone ?? '';
          setVerifiedPhone(phone);
          setState('verified');
          await refreshProfile().catch(() => undefined);
          await queryClient.invalidateQueries({ queryKey: ['orders'] });
          toast.success('¡Tu WhatsApp quedó vinculado y verificado!');
          if (phone) onVerified?.(phone);
        } else if (res.status === 'conflict') {
          stopTimers();
          activeChallengeIdRef.current = null;
          setState('conflict');
        } else if (res.status === 'expired') {
          stopTimers();
          activeChallengeIdRef.current = null;
          setState('expired');
        }
      } catch {
        // Error transitorio de red: se reintenta en el próximo ciclo de polling.
      } finally {
        pollingInFlightRef.current = false;
      }
    },
    [onVerified, queryClient, refreshProfile, stopTimers]
  );

  useEffect(() => {
    if (!open || state !== 'waiting' || !challenge) return undefined;

    const challengeId = challenge.challengeId;
    const expiresAtMs = Date.parse(challenge.expiresAt);

    const updateRemaining = () => {
      const left = expiresAtMs - Date.now();
      if (left <= 0) {
        setRemainingMs(0);
        stopTimers();
        activeChallengeIdRef.current = null;
        setState('expired');
        return;
      }
      setRemainingMs(left);
    };

    updateRemaining();
    countdownTimerRef.current = window.setInterval(updateRemaining, 1000);
    pollTimerRef.current = window.setInterval(() => {
      void checkStatus(challengeId);
    }, POLL_INTERVAL_MS);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        updateRemaining();
        void checkStatus(challengeId);
      }
    };
    const handleFocus = () => {
      updateRemaining();
      void checkStatus(challengeId);
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleFocus);

    return () => {
      stopTimers();
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleFocus);
    };
  }, [open, state, challenge, checkStatus, stopTimers]);

  const startLinking = async () => {
    stopTimers();
    setErrorText('');
    setState('starting');
    try {
      const data = await api.post<PhoneLinkStartResponse>('/me/phone/link/start', {});
      activeChallengeIdRef.current = data.challengeId;
      setChallenge(data);
      const expiresAtMs = Date.parse(data.expiresAt);
      setRemainingMs(Math.max(0, expiresAtMs - Date.now()));
      setState('waiting');
      window.open(data.waUrl, '_blank', 'noopener,noreferrer');
    } catch (error) {
      setErrorText(errorMessage(error));
      setState('error');
    }
  };

  const handleCopyCode = async () => {
    if (!challenge?.code) return;
    try {
      await navigator.clipboard.writeText(challenge.code);
      setCopied(true);
      toast.success('Código copiado.');
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('No se pudo copiar automáticamente. Selecciónalo manualmente.');
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title={
        <span className="inline-flex items-center gap-2 text-sm font-semibold text-white">
          <MessageCircle className="h-4 w-4 text-emerald-400" aria-hidden />
          {isVerified && currentPhone ? 'Cambiar teléfono por WhatsApp' : 'Vincular teléfono por WhatsApp'}
        </span>
      }
      description="Sin códigos SMS: confirmas tu número enviando un mensaje rápido al bot oficial de Refill Store."
    >
      {state === 'idle' && (
        <div className="space-y-4">
          {currentPhone && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-base-600 bg-base-900/70 px-3.5 py-2.5 text-xs">
              <span className="text-slate-400">Número actual</span>
              <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                {currentPhone}
                {isVerified ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                    <ShieldCheck className="h-3 w-3" aria-hidden />
                    Verificado
                  </span>
                ) : (
                  <span className="rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                    Sin verificar
                  </span>
                )}
              </span>
            </div>
          )}

          <ol className="space-y-2 rounded-xl border border-base-600 bg-base-900/50 p-3.5 text-xs text-slate-300">
            <li className="flex gap-2">
              <span className="font-bold text-emerald-400">1.</span>
              <span>Pulsa el botón para generar tu código único (válido por 5 minutos).</span>
            </li>
            <li className="flex gap-2">
              <span className="font-bold text-emerald-400">2.</span>
              <span>Envía ese código tal cual en el chat oficial de RefillBot por WhatsApp.</span>
            </li>
            <li className="flex gap-2">
              <span className="font-bold text-emerald-400">3.</span>
              <span>Esta pantalla detecta la confirmación en vivo automáticamente.</span>
            </li>
          </ol>

          <Button
            fullWidth
            onClick={() => void startLinking()}
            leftIcon={<MessageCircle className="h-4 w-4" aria-hidden />}
            className="bg-emerald-600 text-white hover:bg-emerald-500"
          >
            Vincular con WhatsApp
          </Button>
        </div>
      )}

      {state === 'starting' && (
        <div className="flex flex-col items-center justify-center gap-3 py-8 text-center">
          <Loader2 className="h-7 w-7 animate-spin text-emerald-400" aria-hidden />
          <p className="text-sm font-medium text-white">Generando tu código seguro…</p>
          <p className="text-xs text-slate-400">Un momento, ya abrimos WhatsApp.</p>
        </div>
      )}

      {state === 'waiting' && challenge && (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5">
            <span className="inline-flex items-center gap-2 text-xs font-medium text-emerald-200">
              <span className="relative flex h-2.5 w-2.5 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400" />
              </span>
              Esperando tu mensaje en WhatsApp…
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-base-900/70 px-2 py-1 font-mono text-xs font-semibold text-white">
              <Clock className="h-3.5 w-3.5 text-emerald-400" aria-hidden />
              {formatCountdown(remainingMs)}
            </span>
          </div>

          <div className="rounded-xl border border-base-600 bg-base-900/70 p-4 text-center">
            <p className="text-[11px] uppercase tracking-wider text-slate-400">
              Tu código de un solo uso
            </p>
            <div className="mt-2 flex items-center justify-center gap-2">
              <code className="select-all rounded-lg border border-base-600 bg-base-800 px-3 py-1.5 font-mono text-lg font-bold tracking-widest text-white">
                {challenge.code}
              </code>
              <button
                type="button"
                onClick={() => void handleCopyCode()}
                aria-label="Copiar código"
                className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-base-600 bg-base-800 text-slate-300 transition hover:border-emerald-500/50 hover:text-white"
              >
                {copied ? (
                  <Check className="h-4 w-4 text-emerald-400" aria-hidden />
                ) : (
                  <Copy className="h-4 w-4" aria-hidden />
                )}
              </button>
            </div>
            <p className="mt-2 text-xs text-slate-400">
              Si no se abrió WhatsApp automáticamente o estás en PC, puedes abrirlo abajo o enviar este código manualmente desde tu teléfono.
            </p>
          </div>

          <div className="space-y-2">
            <a
              href={challenge.waUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-4 py-2.5 text-sm font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
            >
              <ExternalLink className="h-4 w-4" aria-hidden />
              Abrir WhatsApp de nuevo
            </a>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              fullWidth
              onClick={onClose}
            >
              Cancelar
            </Button>
          </div>
        </div>
      )}

      {state === 'verified' && (
        <div className="space-y-4 py-2 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
            <CheckCircle2 className="h-7 w-7" aria-hidden />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-white">¡WhatsApp vinculado con éxito!</h3>
            <p className="text-xs text-slate-400">
              Tu número quedó verificado en tu cuenta de Refill Store.
            </p>
          </div>
          {verifiedPhone && (
            <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-1.5 text-xs font-semibold text-emerald-200">
              <ShieldCheck className="h-4 w-4 text-emerald-400" aria-hidden />
              <span>{verifiedPhone}</span>
              <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300">
                Verificado
              </span>
            </div>
          )}
          <Button fullWidth onClick={onClose}>
            Listo
          </Button>
        </div>
      )}

      {state === 'conflict' && (
        <div className="space-y-4 py-2 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-amber-500/30 bg-amber-500/15 text-amber-400">
            <AlertTriangle className="h-6 w-6" aria-hidden />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-white">Número ya en uso</h3>
            <p className="text-xs text-slate-400">
              Este número de WhatsApp ya está vinculado a otra cuenta de Refill Store. Puedes generar un nuevo código e intentarlo desde otro número.
            </p>
          </div>
          <Button
            fullWidth
            onClick={() => void startLinking()}
            leftIcon={<RefreshCw className="h-4 w-4" aria-hidden />}
          >
            Generar nuevo código
          </Button>
        </div>
      )}

      {state === 'expired' && (
        <div className="space-y-4 py-2 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-amber-500/30 bg-amber-500/15 text-amber-400">
            <Clock className="h-6 w-6" aria-hidden />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-white">Código expirado</h3>
            <p className="text-xs text-slate-400">
              El código venció o dejó de ser válido. Genera uno nuevo para continuar con la vinculación.
            </p>
          </div>
          <Button
            fullWidth
            onClick={() => void startLinking()}
            leftIcon={<RefreshCw className="h-4 w-4" aria-hidden />}
          >
            Generar nuevo código
          </Button>
        </div>
      )}

      {state === 'error' && (
        <div className="space-y-4 py-2 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-red-500/30 bg-red-500/15 text-red-400">
            <AlertTriangle className="h-6 w-6" aria-hidden />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-white">No pudimos iniciar la vinculación</h3>
            <p className="text-xs text-slate-400">{errorText || 'Intenta de nuevo en unos momentos.'}</p>
          </div>
          <Button
            fullWidth
            onClick={() => void startLinking()}
            leftIcon={<RefreshCw className="h-4 w-4" aria-hidden />}
          >
            Reintentar
          </Button>
        </div>
      )}
    </Modal>
  );
}
