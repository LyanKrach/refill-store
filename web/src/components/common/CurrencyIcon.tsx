/**
 * Ícono de la moneda de un juego o de una variante visual resuelta (`resolveProductCurrencyVisual`).
 *
 * Nunca muestra la moneda base en productos especiales (`special_placeholder`) ni en monedas
 * adicionales (`extra` / `extra_badge`), incluso si falla la carga de la imagen.
 */
import { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import type { CurrencyVisual } from '@/lib/currencyVisual';
import { cn } from '@/lib/utils';
import type { Game } from '@/types/models';

interface CurrencyIconProps {
  game?: Pick<Game, 'currencyIcon' | 'currencyIconUrl' | 'currencyLabel'> | null;
  visual?: CurrencyVisual | null;
  /** Clases de tamaño; por defecto un cuadrado de 1.5rem. */
  className?: string;
}

export function CurrencyIcon({ game, visual, className }: CurrencyIconProps) {
  const [failed, setFailed] = useState(false);
  const url = (visual ? visual.imageUrl : game?.currencyIconUrl)?.trim() || '';
  const emoji = (visual ? visual.emoji : game?.currencyIcon)?.trim() || '';
  const badgeText = visual?.badgeText?.trim() || '';

  useEffect(() => setFailed(false), [url]);

  if (url && !failed) {
    return (
      <img
        src={url}
        alt=""
        aria-hidden
        loading="lazy"
        onError={() => setFailed(true)}
        className={cn('h-6 w-6 shrink-0 object-contain', className)}
      />
    );
  }

  // Especial sin imagen propia (o si falló su imagen): icono neutro sin moneda base.
  if (visual?.mode === 'special_placeholder' || visual?.isSpecial) {
    return (
      <span
        aria-hidden
        className={cn(
          'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-base-500/80 bg-base-700/70 text-slate-300',
          className
        )}
      >
        <Sparkles className="h-[58%] w-[58%]" aria-hidden />
      </span>
    );
  }

  if (badgeText) {
    return (
      <span
        aria-label={visual?.label || badgeText}
        className={cn(
          'inline-flex h-7 shrink-0 items-center justify-center rounded-lg border border-amber-400/55 bg-amber-500/20 px-1.5 text-[10px] font-black uppercase leading-none tracking-wider text-amber-200',
          className
        )}
      >
        {badgeText}
      </span>
    );
  }

  // Si era moneda adicional y falló su imagen sin emoji configurado, jamás caer a la moneda base.
  if (visual?.source === 'extra' && !emoji) {
    const fallbackBadge = (visual.key || visual.label || 'EXTRA').trim().slice(0, 6).toUpperCase();
    return (
      <span
        aria-label={visual.label || fallbackBadge}
        className={cn(
          'inline-flex h-7 shrink-0 items-center justify-center rounded-lg border border-amber-400/55 bg-amber-500/20 px-1.5 text-[10px] font-black uppercase leading-none tracking-wider text-amber-200',
          className
        )}
      >
        {fallbackBadge}
      </span>
    );
  }

  return (
    <span
      aria-hidden
      className={cn('inline-flex h-6 w-6 shrink-0 items-center justify-center leading-none', className)}
    >
      {emoji || game?.currencyIcon || '🎮'}
    </span>
  );
}
