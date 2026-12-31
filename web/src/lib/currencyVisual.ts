import type { Game, GameCurrencyVariant, PublicProduct } from '@/types/models';
import { PUBG_MOBILE_GLOBAL_GAME_ID, isPubgWowProduct } from '@/lib/pubg';

const SPECIAL_NON_CURRENCY_RE =
  /\b(prime|pass|pase|membership|membres[ií]a|card|tarjeta|bundle|cofre|chest|bag|bolsa|evo|subscription|suscripci[oó]n|weekly|monthly|semanal|mensual|pack|paquete|giftpack|emblem|emblema|first\s+purchase\s+pack|primera\s+compra|reward|rewards|reserve|rental|voucher|deal|box|crate|ticket|vip|level\s*up|subida\s+de\s+nivel)\b/i;

export type CurrencyVisualMode =
  | 'base'
  | 'extra'
  | 'extra_badge'
  | 'custom_image'
  | 'special_placeholder';

export interface CurrencyVisual {
  mode: CurrencyVisualMode;
  source: 'extra' | 'main' | 'product' | 'special';
  key: string | null;
  label: string;
  imageUrl: string | null;
  emoji: string | null;
  badgeText: string | null;
  isSpecial: boolean;
}

export type CurrencyVisualGameInput = Pick<
  Game,
  'id' | 'currencyLabel' | 'currencyIcon' | 'currencyIconUrl' | 'extraCurrencies'
> &
  Partial<Pick<Game, 'providerFamily' | 'coverUrl' | 'logoUrl'>>;

export type CurrencyVisualProductInput = Partial<
  Pick<PublicProduct, 'id' | 'gameId' | 'name' | 'kind' | 'subcategory' | 'imageUrl'>
>;

export function normalizeCurrencyKey(raw: string | null | undefined): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesWholeWord(text: string, keyword: string): boolean {
  const cleanKw = keyword.trim().toLowerCase();
  if (!cleanKw) return false;
  const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(cleanKw)}(?=$|[^a-z0-9])`, 'i');
  return pattern.test(text);
}

function resolveProductOwnImage(
  game: CurrencyVisualGameInput | null | undefined,
  product: CurrencyVisualProductInput | null | undefined
): string | null {
  const url = String(product?.imageUrl ?? '').trim();
  if (!url) return null;
  if (game?.providerFamily && game.providerFamily !== 'topup') return url;
  if (url === game?.coverUrl?.trim() || url === game?.logoUrl?.trim()) return null;
  return url;
}

function isNonBaseSpecialProduct(product: CurrencyVisualProductInput | null | undefined): boolean {
  if (!product) return false;
  if (product.kind === 'special' || product.kind === 'level_up') return true;
  if (normalizeCurrencyKey(product.subcategory) === 'special') return true;
  if (product.kind === 'combo') return false;
  return SPECIAL_NON_CURRENCY_RE.test(String(product.name ?? ''));
}

export function resolveCurrencyVariantVisual(
  game: CurrencyVisualGameInput | null | undefined,
  variantKey: string | null | undefined
): CurrencyVisual {
  const cleanKey = normalizeCurrencyKey(variantKey);
  const extras = Array.isArray(game?.extraCurrencies) ? game!.extraCurrencies! : [];
  const matched = cleanKey
    ? extras.find((item) => normalizeCurrencyKey(item.key) === cleanKey)
    : undefined;

  if (matched) {
    const img = matched.imageUrl?.trim() || null;
    const emo = matched.emoji?.trim() || null;
    const key = normalizeCurrencyKey(matched.key);
    if (img || emo) {
      return {
        mode: 'extra',
        source: 'extra',
        key,
        label: matched.label || matched.key,
        imageUrl: img,
        emoji: emo,
        badgeText: null,
        isSpecial: false,
      };
    }
    return {
      mode: 'extra_badge',
      source: 'extra',
      key,
      label: matched.label || matched.key,
      imageUrl: null,
      emoji: null,
      badgeText: key === 'wow' ? 'WOW' : (matched.label || matched.key || 'EXTRA').trim().slice(0, 6).toUpperCase(),
      isSpecial: false,
    };
  }

  if (game?.id === PUBG_MOBILE_GLOBAL_GAME_ID && cleanKey === 'wow') {
    return {
      mode: 'extra_badge',
      source: 'extra',
      key: 'wow',
      label: 'Monedas WOW',
      imageUrl: null,
      emoji: null,
      badgeText: 'WOW',
      isSpecial: false,
    };
  }

  return {
    mode: 'base',
    source: 'main',
    key: null,
    label: game?.currencyLabel || 'Monedas',
    imageUrl: game?.currencyIconUrl?.trim() || null,
    emoji: game?.currencyIcon?.trim() || '🎮',
    badgeText: null,
    isSpecial: false,
  };
}

/**
 * Jerarquía estricta:
 * 1. Especiales / no-moneda base -> imagen propia o `special_placeholder` (NUNCA moneda base).
 * 2. Moneda adicional en `game.extraCurrencies` -> `imageUrl` -> `emoji` -> badge textual (NUNCA moneda base).
 * 3. Moneda base (`package`/`combo` estándar) -> imagen propia -> moneda principal del juego.
 */
export function resolveProductCurrencyVisual(
  game: CurrencyVisualGameInput | null | undefined,
  product?: CurrencyVisualProductInput | null
): CurrencyVisual {
  const extras = Array.isArray(game?.extraCurrencies) ? game!.extraCurrencies! : [];
  const productSub = normalizeCurrencyKey(product?.subcategory);
  const productName = String(product?.name ?? '').trim();
  const ownImage = resolveProductOwnImage(game, product);
  const explicitlySpecial =
    product?.kind === 'special' || product?.kind === 'level_up' || productSub === 'special';

  let matched: GameCurrencyVariant | undefined;
  if (!explicitlySpecial) {
    if (productSub) {
      matched = extras.find((item) => normalizeCurrencyKey(item.key) === productSub);
    }
    if (!matched && productName) {
      matched = extras.find(
        (item) =>
          Array.isArray(item.keywords) && item.keywords.some((kw) => matchesWholeWord(productName, kw))
      );
    }
  }

  const isWowFallback =
    !explicitlySpecial &&
    isPubgWowProduct(product, game as Pick<Game, 'id' | 'name'> | null);

  // 1) Especiales / no-moneda base: imagen propia o placeholder neutro (NUNCA moneda base)
  if (!matched && !isWowFallback && isNonBaseSpecialProduct(product)) {
    if (ownImage) {
      return {
        mode: 'custom_image',
        source: 'product',
        key: null,
        label: productName || 'Especial',
        imageUrl: ownImage,
        emoji: null,
        badgeText: null,
        isSpecial: true,
      };
    }
    return {
      mode: 'special_placeholder',
      source: 'special',
      key: null,
      label: productName || 'Especial',
      imageUrl: null,
      emoji: null,
      badgeText: null,
      isSpecial: true,
    };
  }

  // 2) Moneda adicional registrada (o WOW de PUBG): nunca cae a moneda base
  if (matched) {
    const img = matched.imageUrl?.trim() || null;
    const emo = matched.emoji?.trim() || null;
    const key = normalizeCurrencyKey(matched.key);
    if (img || emo) {
      return {
        mode: 'extra',
        source: 'extra',
        key,
        label: matched.label || matched.key,
        imageUrl: img,
        emoji: emo,
        badgeText: null,
        isSpecial: false,
      };
    }
    return {
      mode: 'extra_badge',
      source: 'extra',
      key,
      label: matched.label || (isWowFallback ? 'Monedas WOW' : matched.key),
      imageUrl: null,
      emoji: null,
      badgeText:
        key === 'wow' || isWowFallback
          ? 'WOW'
          : (matched.label || matched.key || 'EXTRA').trim().slice(0, 6).toUpperCase(),
      isSpecial: false,
    };
  }

  if (isWowFallback) {
    return {
      mode: 'extra_badge',
      source: 'extra',
      key: 'wow',
      label: 'Monedas WOW',
      imageUrl: null,
      emoji: null,
      badgeText: 'WOW',
      isSpecial: false,
    };
  }

  // 3) Paquete estándar de moneda base
  if (ownImage) {
    return {
      mode: 'custom_image',
      source: 'product',
      key: null,
      label: productName || game?.currencyLabel || 'Monedas',
      imageUrl: ownImage,
      emoji: null,
      badgeText: null,
      isSpecial: false,
    };
  }

  return {
    mode: 'base',
    source: 'main',
    key: null,
    label: game?.currencyLabel || 'Monedas',
    imageUrl: game?.currencyIconUrl?.trim() || null,
    emoji: game?.currencyIcon?.trim() || '🎮',
    badgeText: null,
    isSpecial: false,
  };
}
