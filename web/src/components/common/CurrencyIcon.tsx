/**
 * Ícono de la moneda de un juego o de una variante resuelta (`extraCurrencies`).
 */
import { useEffect, useState } from 'react';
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

  return (
    <span
      aria-hidden
      className={cn('inline-flex h-6 w-6 shrink-0 items-center justify-center leading-none', className)}
    >
      {emoji || game?.currencyIcon || '🎮'}
    </span>
  );
}
