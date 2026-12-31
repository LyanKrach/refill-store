import type { Game, GameCurrencyVariant, PublicProduct } from '@/types/models';
import { PUBG_MOBILE_GLOBAL_GAME_ID, isPubgWowProduct } from '@/lib/pubg';

export interface CurrencyVisual {
  source: 'extra' | 'main';
  key: string | null;
  label: string;
  imageUrl: string | null;
  emoji: string | null;
  badgeText: string | null;
}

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

export function resolveCurrencyVariantVisual(
  game: Pick<Game, 'id' | 'currencyLabel' | 'currencyIcon' | 'currencyIconUrl' | 'extraCurrencies'> | null | undefined,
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
    if (img || emo) {
      return {
        source: 'extra',
        key: normalizeCurrencyKey(matched.key),
        label: matched.label || matched.key,
        imageUrl: img,
        emoji: emo,
        badgeText: null,
      };
    }
  }

  if (game?.id === PUBG_MOBILE_GLOBAL_GAME_ID && cleanKey === 'wow') {
    return {
      source: 'extra',
      key: 'wow',
      label: matched?.label || 'Monedas WOW',
      imageUrl: null,
      emoji: null,
      badgeText: 'WOW',
    };
  }

  return {
    source: 'main',
    key: null,
    label: game?.currencyLabel || 'Monedas',
    imageUrl: game?.currencyIconUrl?.trim() || null,
    emoji: game?.currencyIcon?.trim() || '🎮',
    badgeText: null,
  };
}

export function resolveProductCurrencyVisual(
  game: Pick<Game, 'id' | 'currencyLabel' | 'currencyIcon' | 'currencyIconUrl' | 'extraCurrencies'> | null | undefined,
  product?: Partial<Pick<PublicProduct, 'id' | 'gameId' | 'name' | 'subcategory'>> | null
): CurrencyVisual {
  const extras = Array.isArray(game?.extraCurrencies) ? game!.extraCurrencies! : [];
  const productSub = normalizeCurrencyKey(product?.subcategory);
  const productName = String(product?.name ?? '').trim();

  // 1) Coincidencia exacta por `product.subcategory` contra `extraCurrencies[].key`
  let matched: GameCurrencyVariant | undefined;
  if (productSub) {
    matched = extras.find((item) => normalizeCurrencyKey(item.key) === productSub);
  }
  // 2) Coincidencia por palabra completa en `keywords` sobre el nombre del producto
  if (!matched && productName) {
    matched = extras.find(
      (item) =>
        Array.isArray(item.keywords) && item.keywords.some((kw) => matchesWholeWord(productName, kw))
    );
  }

  const isWowFallback = isPubgWowProduct(product, game as Pick<Game, 'id' | 'name'> | null);

  if (matched) {
    const img = matched.imageUrl?.trim() || null;
    const emo = matched.emoji?.trim() || null;
    if (img || emo) {
      return {
        source: 'extra',
        key: normalizeCurrencyKey(matched.key),
        label: matched.label || matched.key,
        imageUrl: img,
        emoji: emo,
        badgeText: null,
      };
    }
    if (isWowFallback) {
      return {
        source: 'extra',
        key: normalizeCurrencyKey(matched.key),
        label: matched.label || 'Monedas WOW',
        imageUrl: null,
        emoji: null,
        badgeText: 'WOW',
      };
    }
  }

  // SKU WOW de PUBG sin entrada ni imagen/emoji configurados: nunca mostrar icono de UC
  if (isWowFallback) {
    return {
      source: 'extra',
      key: 'wow',
      label: 'Monedas WOW',
      imageUrl: null,
      emoji: null,
      badgeText: 'WOW',
    };
  }

  return {
    source: 'main',
    key: null,
    label: game?.currencyLabel || 'Monedas',
    imageUrl: game?.currencyIconUrl?.trim() || null,
    emoji: game?.currencyIcon?.trim() || '🎮',
    badgeText: null,
  };
}
