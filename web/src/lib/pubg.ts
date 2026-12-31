import type { Game, PublicProduct } from '@/types/models';

export const PUBG_MOBILE_GLOBAL_GAME_ID = 'co-topup-pubg-mobile-global';
export const PUBG_WOW_CHECKOUT_REMINDER = 'Solo válidas en modo WOW · No son UC';

const PUBG_WOW_LABEL_RE = /\b(?:wow|world\s+of\s+wonder)\b/i;
const PUBG_SPECIAL_LABEL_RE =
  /\b(prime|pass|pase|membership|membres[ií]a|pack|paquete|emblem|emblema|first\s+purchase|primera\s+compra|weekly|semanal|monthly|mensual)\b/i;

export type PubgSubcategory = 'uc' | 'wow' | 'special';

export function isPubgMobileGlobalGame(
  game: Pick<Game, 'id' | 'name'> | null | undefined
): boolean {
  if (!game) return false;
  return game.id === PUBG_MOBILE_GLOBAL_GAME_ID;
}

export function isPubgWowProduct(
  product: Partial<Pick<PublicProduct, 'id' | 'gameId' | 'name' | 'subcategory'>> | null | undefined,
  game?: Pick<Game, 'id' | 'name'> | null
): boolean {
  if (!product) return false;
  const gameId = game?.id || product.gameId || (typeof product.id === 'string' ? product.id.split('--')[0] : '');
  if (gameId !== PUBG_MOBILE_GLOBAL_GAME_ID) return false;
  if (product.subcategory === 'wow') return true;
  if (product.subcategory === 'uc' || product.subcategory === 'special') return false;
  return PUBG_WOW_LABEL_RE.test(product.name || '');
}

export function classifyPubgMobileProduct(
  product: Pick<PublicProduct, 'id' | 'gameId' | 'name' | 'kind' | 'subcategory'>
): PubgSubcategory {
  if (
    product.subcategory === 'uc' ||
    product.subcategory === 'wow' ||
    product.subcategory === 'special'
  ) {
    return product.subcategory;
  }
  if (product.kind === 'special' || product.kind === 'level_up') return 'special';
  const name = product.name || '';
  if (PUBG_SPECIAL_LABEL_RE.test(name)) return 'special';
  if (PUBG_WOW_LABEL_RE.test(name)) return 'wow';
  return 'uc';
}
