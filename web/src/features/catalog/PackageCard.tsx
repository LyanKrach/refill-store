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
import { Check, MessageCircle, Star, Zap } from 'lucide-react';
import { CurrencyIcon } from '@/components/common/CurrencyIcon';
import { formatBs, formatProductBadge, formatUsd } from '@/lib/format';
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
  const soldOut = product.stock !== null && product.stock <= 0;
  const isBlocked = !soldOut && Boolean(disabledBadge);
  const isDisabled = soldOut || isBlocked;
  const isManual = product.fulfillment === 'manual';
  const hasDiscount = product.compareAtUsd !== null && product.compareAtUsd > product.priceUsd;
  const effectiveImageUrl =
    product.imageUrl === '/products/caja-evo.svg' ||
    (!product.imageUrl && /caja/i.test(product.name) && /evo/i.test(product.name))
      ? DEFAULT_EVO_BOX_IMAGE_URL
      : product.imageUrl;
  const hasCustomImage = Boolean(effectiveImageUrl && effectiveImageUrl !== game.coverUrl && effectiveImageUrl !== game.logoUrl);
  const showProductImage = Boolean(effectiveImageUrl && (game.providerFamily !== 'topup' || hasCustomImage));
  // Los catálogos sincronizados (FazerCards antes, Central One ahora) nombran
  // cada oferta a su manera: el nombre dice más que la cantidad sola.
  const isSyncedCatalog = game.provider === 'fazercards' || game.provider === 'centralone';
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
        'neon-card sheen flex w-full flex-col p-3 text-left',
        isDisabled ? 'cursor-not-allowed opacity-50' : 'hover:-translate-y-0.5'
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
        <span className="absolute right-0 top-2 z-10 flex items-center">
          {displayBadge ? (
            <span
              className="rounded-l-full px-2 py-0.5 text-[9px] font-black uppercase tracking-wider text-white shadow-sm"
              style={{ backgroundColor: accent }}
            >
              {displayBadge}
            </span>
          ) : product.featured ? (
            <span className="flex items-center gap-0.5 rounded-l-full bg-amber-400 px-2 py-0.5 text-[9px] font-black uppercase tracking-wider text-base-900 shadow-sm">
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
      <div className={cn("mb-2 flex items-start gap-2 pt-3", (displayBadge || product.featured) && "pt-5")}>
        {/* Un pase o una tarjeta no entregan monedas del juego, así que pintar
            ahí el diamante confunde: si el producto trae su propia imagen, esa
            manda. */}
        {showProductImage ? (
          <img
            src={effectiveImageUrl}
            alt=""
            aria-hidden
            loading="lazy"
            className="h-7 w-7 shrink-0 self-center object-contain"
          />
        ) : (
          <CurrencyIcon game={game} className="h-7 w-7 self-center text-2xl" />
        )}
        <div className="min-w-0 flex-1">
          {showOfferName ? (
            <p className="line-clamp-2 text-xs sm:text-sm font-bold leading-tight text-white">{product.name}</p>
          ) : (
            <>
              <p className="text-xl font-black leading-none text-white">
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
      <div className="mt-auto">
        <p className="text-base font-extrabold leading-tight tabular text-white">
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

      <span
        className={cn(
          'mt-2 inline-flex items-center gap-1 self-start rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide',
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

      {soldOut && (
        <span className="absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-base-900/70 text-xs font-bold text-red-300">
          AGOTADO
        </span>
      )}

      {isBlocked && disabledBadge && (
        <span
          className={cn(
            'absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-base-950/75 px-2 text-center text-[11px] font-extrabold uppercase tracking-wide',
            disabledKind === 'owned' ? 'text-amber-300' : 'text-sky-200'
          )}
        >
          <span
            className={cn(
              'rounded-full border px-2.5 py-1 shadow-sm',
              disabledKind === 'owned'
                ? 'border-amber-400/50 bg-amber-500/20 text-amber-200'
                : 'border-sky-400/45 bg-sky-500/20 text-sky-100'
            )}
          >
            {disabledBadge}
          </span>
        </span>
      )}
    </motion.button>
  );
}
