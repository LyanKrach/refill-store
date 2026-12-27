/**
 * Componente compartido para mostrar la cuenta verificada y su desplegable "Cambiar ID".
 * Reutilizado por `GamePage` y `CartCheckoutPage` para evitar divergencias.
 */
import { CheckCircle2, ChevronDown } from 'lucide-react';
import {
  PlayerProfileCard,
  type EnrichedFreeFireProfile,
} from '@/components/PlayerProfileCard';
import { cn } from '@/lib/utils';

interface VerifiedPlayerCardProps {
  uid: string;
  serverId?: string | null;
  nickname: string;
  region?: string | null;
  profile?: EnrichedFreeFireProfile | null;
  compact?: boolean;
  /** Cuando no hay perfil rico (ej. Blood Strike), pinta una sola fila ultra compacta. */
  singleLineWhenNoProfile?: boolean;
  changeOpen?: boolean;
  onToggleChange?: () => void;
  changeLabel?: string;
  className?: string;
}

export function VerifiedPlayerCard({
  uid,
  serverId,
  nickname,
  region,
  profile,
  compact = false,
  singleLineWhenNoProfile = false,
  changeOpen = false,
  onToggleChange,
  changeLabel = 'Cambiar ID',
  className,
}: VerifiedPlayerCardProps) {
  if (!profile && singleLineWhenNoProfile) {
    const labelName = nickname || 'Cuenta verificada';
    return (
      <div
        className={cn(
          'flex min-h-[40px] items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-white',
          className
        )}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
          <span className="truncate font-semibold text-white">{labelName}</span>
          <span className="shrink-0 text-slate-400">·</span>
          <span className="truncate font-mono text-slate-300">
            ID {uid}
            {serverId ? ` (${serverId})` : ''}
          </span>
        </div>
        {onToggleChange && (
          <button
            type="button"
            onClick={onToggleChange}
            aria-expanded={changeOpen}
            className="shrink-0 font-semibold text-emerald-300 transition hover:text-white"
          >
            {changeOpen ? 'Cerrar' : 'Cambiar'}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className={className}>
      <div data-tour="verified-player-badge">
        <PlayerProfileCard
          uid={uid}
          nickname={nickname}
          region={region}
          profile={profile ?? null}
          compact={compact}
        />
      </div>

      {onToggleChange && (
        <button
          type="button"
          onClick={onToggleChange}
          aria-expanded={changeOpen}
          className={cn(
            'flex items-center gap-1.5 text-slate-400 transition-colors hover:text-white',
            compact ? 'mt-2 text-xs font-medium' : 'mt-3 text-sm'
          )}
        >
          {changeLabel}
          <ChevronDown
            className={cn('h-4 w-4 transition-transform', changeOpen && 'rotate-180')}
            aria-hidden
          />
        </button>
      )}
    </div>
  );
}
