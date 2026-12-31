/**
 * Normalización y resolución genérica de iconos por moneda para juegos con 2+ monedas.
 *
 * Jerarquía estricta en `resolveProductCurrencyVisual(game, product)`:
 * 1. Especiales / no-moneda base (`kind === 'special' | 'level_up'`, `subcategory === 'special'`,
 *    pases, tarjetas, Prime, membresías, packs, emblemas): imagen propia del producto o
 *    `special_placeholder` (NUNCA moneda base del juego).
 * 2. Moneda adicional en `game.extraCurrencies` (match por `subcategory` o palabra completa en `keywords`):
 *    su `imageUrl` → su `emoji` → badge textual (`WOW`, etc.). NUNCA moneda base del juego.
 * 3. Moneda base (`kind === 'package' | 'combo'` estándar): imagen propia del producto → moneda principal.
 */
import { invalidArgument } from './errors';
import type { Game, GameCurrencyVariant, Product } from '../types/models';

const PUBG_MOBILE_GLOBAL_GAME_ID = 'co-topup-pubg-mobile-global';
const PUBG_WOW_LABEL_RE = /\b(?:wow|world\s+of\s+wonder)\b/i;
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
  Pick<Product, 'id' | 'gameId' | 'name' | 'kind' | 'subcategory' | 'imageUrl'>
>;

export function normalizeCurrencyKey(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

export function isValidCurrencyImageUrl(url: string): boolean {
  if (!url) return true;
  if (url.startsWith('/')) return !url.startsWith('//');
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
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

function normalizeKeywords(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const kw = String(item ?? '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 40);
    if (!kw || seen.has(kw)) continue;
    seen.add(kw);
    out.push(kw);
    if (out.length >= 12) break;
  }
  return out;
}

export function normalizeExtraCurrencies(
  raw: unknown,
  opts: { onDuplicate?: 'throw' | 'dedupe' } = {}
): GameCurrencyVariant[] {
  if (!Array.isArray(raw)) return [];
  const onDuplicate = opts.onDuplicate ?? 'dedupe';
  const seen = new Set<string>();
  const out: GameCurrencyVariant[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const key = normalizeCurrencyKey(obj.key);
    const label = String(obj.label ?? '').trim().slice(0, 40);
    const imageUrl = String(obj.imageUrl ?? '').trim().slice(0, 500);
    const emoji = String(obj.emoji ?? '').trim().slice(0, 12);
    const keywords = normalizeKeywords(obj.keywords);

    if (!key) {
      if (onDuplicate === 'throw') {
        throw invalidArgument('Cada moneda adicional debe tener una clave válida (ej. wow, tokens).');
      }
      continue;
    }
    if (!label) {
      if (onDuplicate === 'throw') {
        throw invalidArgument(`La moneda «${key}» debe tener un nombre visible.`);
      }
      continue;
    }
    if (!isValidCurrencyImageUrl(imageUrl)) {
      if (onDuplicate === 'throw') {
        throw invalidArgument(`La URL de imagen de la moneda «${key}» no es válida.`);
      }
      continue;
    }
    if (seen.has(key)) {
      if (onDuplicate === 'throw') {
        throw invalidArgument(`Hay dos monedas adicionales con la clave «${key}».`);
      }
      continue;
    }
    seen.add(key);

    out.push({
      key,
      label,
      imageUrl: imageUrl || null,
      emoji: emoji || null,
      ...(keywords.length > 0 ? { keywords } : {}),
    });
  }

  return out;
}

function isPubgWowFallback(
  game: Pick<Game, 'id'> | null | undefined,
  product: CurrencyVisualProductInput | null | undefined
): boolean {
  const gameId = game?.id || product?.gameId || (typeof product?.id === 'string' ? product.id.split('--')[0] : '');
  if (gameId !== PUBG_MOBILE_GLOBAL_GAME_ID) return false;
  if (product?.subcategory === 'wow') return true;
  if (product?.subcategory === 'uc' || product?.subcategory === 'special') return false;
  return PUBG_WOW_LABEL_RE.test(product?.name ?? '');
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

  // 1) Moneda adicional explícita (salvo que el producto esté marcado como especial)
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

  const isWowFallback = !explicitlySpecial && isPubgWowFallback(game, product);

  // 2) Todo producto especial / no-moneda base: imagen propia o placeholder neutro (NUNCA moneda base)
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

  // 3) Moneda adicional registrada (o WOW fallback de PUBG): nunca hace fallback a moneda base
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
    const badgeText =
      key === 'wow' || isWowFallback
        ? 'WOW'
        : (matched.label || matched.key || 'EXTRA').trim().slice(0, 6).toUpperCase();
    return {
      mode: 'extra_badge',
      source: 'extra',
      key,
      label: matched.label || (isWowFallback ? 'Monedas WOW' : matched.key),
      imageUrl: null,
      emoji: null,
      badgeText,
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

  // 4) Paquete de moneda base del juego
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
