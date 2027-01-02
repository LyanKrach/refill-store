/**
 * Escalera de niveles de fidelidad.
 *
 * La tabla de abajo es sólo el punto de partida: el administrador la edita en
 * caliente desde el panel y queda guardada en `config/app.tiers`. Lo que NO se
 * puede editar son las claves (`hierro`, `bronce`, …), porque son las que están
 * escritas en cada perfil de usuario: renombrarlas dejaría a la gente con un
 * nivel que ya no existe. Se editan el umbral, el descuento y los textos.
 *
 * Las funciones son puras y reciben la escalera vigente. Quien tenga acceso a
 * la configuración usa `services/users.activeLadder()`; los umbrales por
 * defecto sólo entran en juego si el documento nunca se editó.
 */
import type { Game, LoyaltyDiscountGroup, Product, TierDefinition, UserTier } from '../types/models';

export type { TierDefinition };

/**
 * Orden canónico de los niveles, de menor a mayor.
 *
 * Es el orden en el que se evalúan y se muestran, y no depende de los umbrales
 * que ponga el administrador: si alguien guardara un umbral fuera de lugar, el
 * saneado lo corrige en vez de reordenar los niveles.
 */
export const TIER_ORDER: readonly UserTier[] = [
  'hierro',
  'bronce',
  'plata',
  'oro',
  'platino',
  'esmeralda',
  'rubi',
  'diamante',
] as const;

/** El escalón más bajo: respaldo ante un perfil sin nivel o con uno desconocido. */
export const BASE_TIER: UserTier = TIER_ORDER[0];

/** Techo defensivo para los descuentos porcentuales. */
export const MAX_DISCOUNT_PERCENT = 100;

export const DEFAULT_TIERS: readonly TierDefinition[] = [
  { tier: 'hierro', label: 'Hierro', minSpentUsd: 0, discountPercent: 0, otherProductsDiscountPercent: 0, profile: 'Cliente inicial' },
  { tier: 'bronce', label: 'Bronce', minSpentUsd: 51, discountPercent: 0.5, otherProductsDiscountPercent: 0.3, profile: 'Primer descuento desbloqueado' },
  { tier: 'plata', label: 'Plata', minSpentUsd: 101, discountPercent: 1, otherProductsDiscountPercent: 0.6, profile: 'Cliente recurrente' },
  { tier: 'oro', label: 'Oro', minSpentUsd: 201, discountPercent: 1.5, otherProductsDiscountPercent: 0.9, profile: 'Comprador frecuente' },
  { tier: 'platino', label: 'Platino', minSpentUsd: 331, discountPercent: 2, otherProductsDiscountPercent: 1.2, profile: 'Usuario VIP' },
  { tier: 'esmeralda', label: 'Esmeralda', minSpentUsd: 500, discountPercent: 3, otherProductsDiscountPercent: 1.5, profile: 'Usuario élite' },
  { tier: 'rubi', label: 'Rubí', minSpentUsd: 701, discountPercent: 4, otherProductsDiscountPercent: 1.8, profile: 'Pequeño revendedor / Pro' },
  { tier: 'diamante', label: 'Diamante', minSpentUsd: 1000, discountPercent: 5, otherProductsDiscountPercent: 2.1, profile: 'Revendedor mayorista / Partner' },
] as const;

function defaultFor(tier: UserTier): TierDefinition {
  return DEFAULT_TIERS.find((entry) => entry.tier === tier) ?? DEFAULT_TIERS[0];
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Clasifica si un producto pertenece al grupo de recarga directa de videojuegos (`true`)
 * o al grupo de Gift Cards / pines / streaming / suscripciones / otros (`false`).
 */
export function isDirectRechargeGame(
  game: Pick<Game, 'providerFamily' | 'requiresPlayerData' | 'loyaltyDiscountGroup'> | null | undefined,
  product?: Pick<Product, 'fulfillment' | 'requiresDeliveryEmail' | 'loyaltyDiscountGroup'> | null
): boolean {
  if (product?.loyaltyDiscountGroup === 'direct_game') return true;
  if (product?.loyaltyDiscountGroup === 'other') return false;
  if (game?.loyaltyDiscountGroup === 'direct_game') return true;
  if (game?.loyaltyDiscountGroup === 'other') return false;

  if (product?.fulfillment === 'instant_inventory') return false;
  if (product?.requiresDeliveryEmail === true) return false;

  const family = game?.providerFamily;
  if (family === 'gift_card' || family === 'game_key' || family === 'streaming' || family === 'ia') {
    return false;
  }
  if (family === 'topup') {
    return true;
  }

  return game?.requiresPlayerData !== false;
}

/**
 * Identifica productos de las familias Streaming o IA (tanto por `providerFamily`
 * como por prefijo de `gameId` de respaldo), cuyos precios y márgenes los define
 * el admin manualmente fuera de la tabla global `non_direct_tiered_profit`.
 */
export function isStreamingOrAiProduct(
  game: Pick<Game, 'id' | 'providerFamily'> | null | undefined,
  product?: Pick<Product, 'gameId'> | null
): boolean {
  const family = String(game?.providerFamily ?? '').toLowerCase();
  if (family === 'streaming' || family === 'ia') return true;
  const gameId = String(game?.id ?? product?.gameId ?? '').toLowerCase();
  return gameId.startsWith('streaming-') || gameId.startsWith('ia-') || gameId === 'ia';
}

/**
 * Indica si un producto debe usar la regla global de ganancia fija por tramos
 * (`non_direct_tiered_profit`). Excluye recargas directas (`isDirectRechargeGame`)
 * y excluye explícitamente Streaming e IA (deja la regla activa para Gift Cards,
 * game keys y otros no-directos). No altera `isDirectRechargeGame`, que sigue
 * gobernando los descuentos de nivel de fidelidad.
 */
export function appliesNonDirectTieredPricing(
  game: Pick<Game, 'id' | 'providerFamily' | 'requiresPlayerData' | 'loyaltyDiscountGroup'> | null | undefined,
  product?: Pick<Product, 'gameId' | 'fulfillment' | 'requiresDeliveryEmail' | 'loyaltyDiscountGroup'> | null
): boolean {
  if (isStreamingOrAiProduct(game, product)) return false;
  return !isDirectRechargeGame(game, product);
}

/**
 * Devuelve una escalera utilizable a partir de lo que haya guardado.
 *
 * Repara en vez de fallar, porque esto corre en el camino de cada compra: un
 * documento a medio migrar no puede tumbar el checkout. La validación estricta
 * (la que sí rechaza) vive en la ruta del panel, que es donde el administrador
 * puede leer el error y corregirlo.
 */
export function normalizeLadder(stored: unknown): TierDefinition[] {
  const list = Array.isArray(stored) ? stored : [];
  const byTier = new Map<UserTier, Partial<TierDefinition>>();
  for (const raw of list) {
    if (raw && typeof raw === 'object' && 'tier' in raw) {
      const entry = raw as Partial<TierDefinition>;
      if (entry.tier && TIER_ORDER.includes(entry.tier)) byTier.set(entry.tier, entry);
    }
  }

  let previousMin = -1;
  return TIER_ORDER.map((tier, index) => {
    const fallback = defaultFor(tier);
    const stored_ = byTier.get(tier);

    const label = typeof stored_?.label === 'string' && stored_.label.trim() ? stored_.label.trim() : fallback.label;
    const profile =
      typeof stored_?.profile === 'string' && stored_.profile.trim() ? stored_.profile.trim() : fallback.profile;
    const discountPercent = clamp(Number(stored_?.discountPercent ?? fallback.discountPercent), 0, MAX_DISCOUNT_PERCENT);
    const otherProductsDiscountPercent = clamp(
      Number(stored_?.otherProductsDiscountPercent ?? fallback.otherProductsDiscountPercent),
      0,
      MAX_DISCOUNT_PERCENT
    );

    // El primer escalón siempre arranca en cero, y cada uno siguiente tiene que
    // superar al anterior: si no, un tramo quedaría sin poder alcanzarse nunca.
    let minSpentUsd = index === 0 ? 0 : clamp(Number(stored_?.minSpentUsd ?? fallback.minSpentUsd), 0, 1_000_000);
    if (minSpentUsd <= previousMin) minSpentUsd = previousMin + 1;
    previousMin = minSpentUsd;

    return { tier, label, minSpentUsd, discountPercent, otherProductsDiscountPercent, profile };
  });
}

/** Nivel que corresponde a un gasto acumulado, según la escalera dada. */
export function tierForSpend(totalSpentUsd: number, ladder: readonly TierDefinition[] = DEFAULT_TIERS): UserTier {
  const spent = Number.isFinite(totalSpentUsd) ? totalSpentUsd : 0;
  // De mayor a menor: el primero que alcanza es el suyo.
  for (let index = ladder.length - 1; index >= 0; index -= 1) {
    if (spent >= ladder[index].minSpentUsd) return ladder[index].tier;
  }
  return BASE_TIER;
}

/** Ambos porcentajes de descuento del nivel (juegos directos y otros productos). */
export function tierDiscountRates(
  tier: UserTier,
  ladder: readonly TierDefinition[] = DEFAULT_TIERS
): { directPercent: number; otherPercent: number } {
  const entry = ladder.find((item) => item.tier === tier);
  if (!entry) return { directPercent: 0, otherPercent: 0 };
  return {
    directPercent: entry.discountPercent ?? 0,
    otherPercent: entry.otherProductsDiscountPercent ?? defaultFor(tier).otherProductsDiscountPercent,
  };
}

/**
 * Descuento permanente del nivel, en porcentaje.
 *
 * Por defecto devuelve el porcentaje de juegos de recarga directa para
 * retrocompatibilidad; pasa `group = 'other'` para Gift Cards, pines, streaming y otros.
 */
export function tierDiscountPercent(
  tier: UserTier,
  ladder: readonly TierDefinition[] = DEFAULT_TIERS,
  group: LoyaltyDiscountGroup = 'direct_game'
): number {
  const rates = tierDiscountRates(tier, ladder);
  return group === 'other' ? rates.otherPercent : rates.directPercent;
}

export function tierDefinition(
  tier: UserTier,
  ladder: readonly TierDefinition[] = DEFAULT_TIERS
): TierDefinition {
  return ladder.find((entry) => entry.tier === tier) ?? defaultFor(tier);
}
