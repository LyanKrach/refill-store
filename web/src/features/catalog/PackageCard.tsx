/**
 * Tarjeta de paquete seleccionable.
 *
 * A diferencia de la versión anterior, no navega: se selecciona en la misma
 * pantalla y el resumen fijo de abajo se actualiza. Así el cliente compara
 * paquetes sin perder el ID que ya escribió.
 *
 * La jerarquía visual pone primero la cantidad de moneda del juego (que es lo
 * que el jugador busca) y después el precio en bolívares (que es lo que va a
 * transferir). El precio en dólares queda de apoyo.
 */
import { motion } from 'framer-motion';
import { Check, Lock, MessageCircle, Star, Zap } from 'lucide-react';
import { CurrencyIcon } from '@/components/common/CurrencyIcon';
import { formatBs, formatProductBadge, formatStockIndicator, formatUsd } from '@/lib/format';
import { isPubgWowProduct } from '@/lib/pubg';
import { cn, hexToRgb } from '@/lib/utils';
import type { Game, PublicProduct } from '@/types/models';

const DEFAULT_EVO_BOX_IMAGE_URL =
  'https://storage.googleapis.com/refill-e254f-catalogo/catalog/productos/1794799515225-f4ef7833.webp';

interface PackageCardProps {
  product: PublicProduct;
  game: Game;
  selected: boolean;
  onSelect: () => void;
  index?: number;
  disabledBadge?: string | null;
  disabledReason?: string | null;
  disabledKind?: 'owned' | 'level' | null;
}

export function PackageCard({
  product,
  game,
  selected,
  onSelect,
  index = 0,
  disabledBadge,
  disabledReason,
  disabledKind,
}: PackageCardProps) {
  const accent = game.accentColor || '#F03030';
  const displayBadge = formatProductBadge(product);
  const stockInfo = formatStockIndicator(product.stock);
  const soldOut = stockInfo?.tone === 'sold_out';
  const isBlocked = !soldOut && Boolean(disabledBadge);
  const isDisabled = soldOut || isBlocked;
  const isManual = product.fulfillment === 'manual';
  const isPubgWow = isPubgWowProduct(product, game);
  const isMusePackage =
    product.id === 'ia-cuenta-muse-incluido' || product.id === 'ia-cuenta-muse';
  const isStackedServiceLogo =
    game.providerFamily === 'streaming' || game.providerFamily === 'ia';
  const hasDiscount = product.compareAtUsd !== null && product.compareAtUsd > product.priceUsd;
  const effectiveImageUrl =
    product.imageUrl === '/products/caja-evo.svg' ||
    (!product.imageUrl && /caja/i.test(product.name) && /evo/i.test(product.name))
      ? DEFAULT_EVO_BOX_IMAGE_URL
      : product.imageUrl;
  const hasCustomImage = Boolean(effectiveImageUrl && effectiveImageUrl !== game.coverUrl && effectiveImageUrl !== game.logoUrl);
  const showProductImage = Boolean(effectiveImageUrl && (game.providerFamily !== 'topup' || hasCustomImage));
  // Los catálogos sincronizados (Central One) nombran
  // cada oferta a su manera: el nombre dice más que la cantidad sola.
  const isSyncedCatalog = game.provider === 'centralone' || game.provider === 'central_one';
  const showOfferName = product.kind === 'special' || product.kind === 'level_up' || (isSyncedCatalog && !/^\s*[\d.,]+(?:\s|$)/.test(product.name));

  const formattedSubtitle = (() => {
    const raw = (product.name || '').trim();
    const currency = (game.currencyLabel || '').trim();
    if (/^\d+(\s*\+\s*\d+)?$/.test(raw) && currency) {
      return `${raw} ${currency}`;
    }
    return raw;
  })();

  return (
    <motion.button
      type="button"
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: Math.min(index * 0.035, 0.4), duration: 0.28 }}
      whileTap={isDisabled ? undefined : { scale: 0.97 }}
      onClick={isDisabled ? undefined : onSelect}
      disabled={isDisabled}
      title={disabledReason || undefined}
      data-selected={selected}
      aria-pressed={selected}
      className={cn(
        'neon-card flex w-full flex-col p-3 text-left',
        isDisabled ? 'cursor-not-allowed [&::before]:hidden' : 'sheen hover:-translate-y-0.5',
        soldOut && 'opacity-45'
      )}
      style={
        {
          '--accent': accent,
          '--accent-soft': `rgba(${hexToRgb(accent)}, 0.26)`,
        } as React.CSSProperties
      }
    >
      {/* Distintivo en la esquina: si tiene un badge propio (ej: COMBO, POPULAR, X EN STOCK),
          se muestra ese badge único para no saturar ni tapar el título con múltiples etiquetas. */}
      {(displayBadge || product.featured) && (
        <span className={cn('absolute right-0 top-2 z-10 flex items-center', isBlocked && 'opacity-50')}>
          {displayBadge ? (
            <span
              data-keep-white="true"
              className="rounded-l-full px-2 py-0.5 text-[9px] font-black uppercase tracking-wider text-white shadow-sm"
              style={{ backgroundColor: accent }}
            >
              {displayBadge}
            </span>
          ) : product.featured ? (
            <span className="flex items-center gap-0.5 rounded-l-full bg-amber-400 px-2 py-0.5 text-[9px] font-black uppercase tracking-wider text-slate-950 shadow-sm">
              <Star className="h-2.5 w-2.5 fill-current" aria-hidden />
              Destacado
            </span>
          ) : null}
        </span>
      )}

      {selected && (
        <motion.span
          initial={{ scale: 0, rotate: -30 }}
          animate={{ scale: 1, rotate: 0 }}
          transition={{ type: 'spring', damping: 13, stiffness: 420 }}
          className="absolute left-2.5 top-2.5 z-10 flex h-5 w-5 items-center justify-center rounded-full text-black"
          style={{ backgroundColor: accent }}
        >
          <Check className="h-3 w-3" strokeWidth={3.5} aria-hidden />
        </motion.span>
      )}

      {/* Cantidad de moneda del juego */}
      <div
        className={cn(
          'mb-2 flex pt-3',
          isStackedServiceLogo ? 'flex-col items-start gap-1.5' : 'items-start gap-2',
          (displayBadge || product.featured || (selected && isStackedServiceLogo)) && 'pt-5',
          isBlocked && 'opacity-45'
        )}
      >
        {/* Un pase o una tarjeta no entregan monedas del juego, así que pintar
            ahí el diamante confunde: si el producto trae su propia imagen, esa
            manda. */}
        {showProductImage ? (
          <img
            src={effectiveImageUrl}
            alt=""
            aria-hidden
            loading="lazy"
            className={
              isStackedServiceLogo
                ? 'h-5 w-auto max-w-[72px] shrink-0 object-contain object-left'
                : 'h-7 w-7 shrink-0 self-center object-contain'
            }
          />
        ) : isPubgWow ? (
          <span
            aria-label="Monedas WOW"
            className="inline-flex h-8 shrink-0 items-center justify-center self-center rounded-lg border border-amber-400/55 bg-amber-500/20 px-1.5 text-[10px] font-black uppercase tracking-wider text-amber-200"
          >
            WOW
          </span>
        ) : (
          <CurrencyIcon
            game={game}
            className={
              isStackedServiceLogo
                ? 'h-5 w-auto max-w-[72px] shrink-0 object-contain object-left text-xl'
                : 'h-7 w-7 self-center text-2xl'
            }
          />
        )}
        <div className={cn('min-w-0', isStackedServiceLogo ? 'w-full' : 'flex-1')}>
          {showOfferName ? (
            <>
              <p
                className={cn(
                  'card-title line-clamp-2 min-w-0 text-xs font-bold text-white sm:text-sm',
                  isStackedServiceLogo ? 'leading-snug' : 'leading-tight'
                )}
                style={{ color: 'var(--card-title, #ffffff)' }}
              >
                {(() => {
                  if (isMusePackage) return 'Muse IA';
                  if (game.providerFamily === 'ia') {
                    const m = /\(([^)]+)\)\s*$/.exec(product.name);
                    if (m?.[1]) return m[1].trim();
                  }
                  if (game.providerFamily === 'streaming' && game.name) {
                    const prefix = game.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const stripped = product.name.replace(new RegExp(`^${prefix}\\s+`, 'i'), '').trim();
                    if (stripped) return stripped;
                  }
                  return product.name;
                })()}
              </p>
              {isMusePackage && (
                <p className="mt-0.5 whitespace-nowrap text-[11px] font-semibold leading-tight text-slate-300">
                  1B de tokens
                </p>
              )}
            </>
          ) : (
            <>
              <p
                className="card-title text-xl font-black leading-none text-white"
                style={{ color: 'var(--card-title, #ffffff)' }}
              >
                {product.amount.toLocaleString('es-VE')}
              </p>
              {product.bonus > 0 && (
                <p className="text-[11px] font-bold leading-tight text-emerald-400">
                  +{product.bonus.toLocaleString('es-VE')} extra
                </p>
              )}
              {isSyncedCatalog && (
                <p className="mt-1 line-clamp-2 text-[11px] leading-tight text-slate-300">{formattedSubtitle}</p>
              )}
            </>
          )}
        </div>
      </div>

      {/* Precio */}
      <div className={cn('mt-auto', isBlocked && 'opacity-45')}>
        <p className="text-[1rem] font-extrabold leading-tight tabular text-white">
          {formatBs(product.priceBs)}
        </p>
        <p className="flex items-center gap-1.5 text-[11px] tabular text-slate-400">
          {formatUsd(product.priceUsd)}
          {hasDiscount && (
            <span className="text-slate-600 line-through">
              {formatUsd(product.compareAtUsd ?? 0)}
            </span>
          )}
        </p>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {isBlocked && disabledBadge ? (
          <span
            className={cn(
              'inline-flex w-fit max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[9.5px] font-bold tracking-wide',
              disabledKind === 'owned'
                ? 'border-red-500/40 bg-red-500/15 text-red-300'
                : 'border-amber-500/35 bg-amber-500/15 text-amber-300'
            )}
          >
            <Lock className="h-2.5 w-2.5 shrink-0" aria-hidden />
            <span className="truncate">{disabledBadge}</span>
          </span>
        ) : (
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide',
              isManual ? 'bg-green-500/15 text-green-300' : 'bg-neon-red/15 text-neon-crimson'
            )}
          >
            {isManual ? (
              <>
                <MessageCircle className="h-2.5 w-2.5" aria-hidden />
                {product.manualFlow === 'whatsapp' ? 'WhatsApp' : 'Manual'}
              </>
            ) : (
              <>
                <Zap className="h-2.5 w-2.5" aria-hidden />
                Instantáneo
              </>
            )}
          </span>
        )}

        {isPubgWow && (
          <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-amber-400/45 bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-amber-200">
            No es UC
          </span>
        )}

        {stockInfo && !soldOut && (
          <span
            className={cn(
              'inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[9px] font-bold leading-none tabular',
              stockInfo.tone === 'critical'
                ? 'border-red-500/45 bg-red-500/15 text-red-300'
                : stockInfo.tone === 'low'
                  ? 'border-amber-500/45 bg-amber-500/15 text-amber-300'
                  : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
            )}
          >
            {stockInfo.label}
          </span>
        )}
      </div>

      {soldOut && (
        <span className="absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-slate-950/65 text-xs font-extrabold uppercase tracking-wider text-red-200 backdrop-blur-[1px]">
          <span
            data-keep-white="true"
            className="rounded-full border border-red-400/50 bg-red-600/90 px-3 py-1 text-[10px] font-black uppercase tracking-wider text-white shadow-sm"
          >
            Agotado
          </span>
        </span>
      )}
    </motion.button>
  );
}
