/** Lectura y escritura del catálogo (juegos y productos). */
import { db, games, products, now } from '../config/firebase';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { notFound, failedPrecondition } from '../lib/errors';
import {
  normalizeNonDirectPricing,
  resolveNonDirectProfitUsd,
  resolveProductPriceWithRule,
  round,
  usdToBs,
} from '../lib/money';
import { isDirectRechargeGame } from '../lib/tiers';
import { getConfig } from './settings';
import type { NonDirectPricingRule } from '../types/models';
import { DEFAULT_PLAYER_FIELD } from '../types/models';
import { paginate, type Page } from '../lib/pagination';
import { FAZER_FREE_FIRE_ID, INEFABLE_FREE_FIRE_ID } from '../lib/storefront';
import { slugify } from '../lib/ids';
import { resolveFazerValidationCategory } from '../lib/validation';
import { resolveRegionInfo, extractPackageRegionNotice, compareCatalogGames } from '../lib/regions';
import { invalidatePublicCatalogCache } from '../lib/publicCatalogCache';
import type { Game, PlayerField, Product, PublicProduct } from '../types/models';

export async function listGames(options: { onlyActive?: boolean } = {}): Promise<Game[]> {
  const snap = await games().orderBy('sortOrder', 'asc').get();
  const all = snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as Game);
  return options.onlyActive ? all.filter((game) => game.active) : all;
}

export type FazerFamily = 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia';
/** Familia del catálogo sincronizado de la tienda .com (FazerCards o Central One). */
export type StorefrontFamily = FazerFamily;

/**
 * Proveedores cuyo catálogo sincronizado se lista en la tienda .com.
 *
 * FazerCards sigue aquí aunque sus juegos queden ocultos tras la migración:
 * la consulta filtra por `active`, así que no se muestran, y si el panel
 * reactiva uno a mano vuelve a aparecer sin tocar código. Central One es el
 * catálogo nuevo. Nunca se añade `inefable`: sus juegos entran por las reglas
 * propias (Free Fire y manuales) y contarlos aquí los duplicaría.
 */
export const STOREFRONT_PROVIDERS = ['fazercards', 'centralone'] as const;
type StorefrontProvider = (typeof STOREFRONT_PROVIDERS)[number];

function isStorefrontProvider(provider: Game['provider']): provider is StorefrontProvider {
  return provider === 'fazercards' || provider === 'centralone';
}

/** Prefijo del id de documento que genera cada sincronización. */
const STOREFRONT_ID_PREFIXES: Record<StorefrontProvider, string> = {
  fazercards: 'fz-',
  centralone: 'co-',
};

/**
 * Juegos fijados al inicio de la portada, en este orden.
 *
 * Los ids de Central One no se fijan aquí: dependen del `product_family_id`
 * del proveedor y la sincronización ya les asigna `sortOrder` por prioridad
 * (Free Fire 10, Blood Strike 20…), que es el desempate tras estos fijos.
 * Los `fz-*` quedan para la convivencia previa al corte: inactivos, se
 * descartan solos.
 */
const HOME_PRIORITY: Partial<Record<FazerFamily, string[]>> = {
  topup: [
    FAZER_FREE_FIRE_ID,
    'freefire-id',
    INEFABLE_FREE_FIRE_ID,
    'fz-topup-blood-strike',
    'fz-topup-pubg-mobile-auto',
    'fz-topup-mobile-legends-global',
    'fz-topup-delta-force',
    'fz-topup-genshin-impact-global',
    'fz-topup-farlight-84',
  ],
  gift_card: [
    'fz-gift_card-google-play-es',
    'fz-gift_card-app-store-itunes-es',
    'fz-gift_card-app-store-itunes-mx',
    'fz-gift_card-steam-wallet-mx',
    'fz-gift_card-roblox-global',
    'fz-gift_card-roblox-mx',
  ],
};

/** Juego del catálogo sincronizado, visible y de la familia pedida. */
function isListedStorefrontGame(game: Game, family: FazerFamily): boolean {
  return (
    game.active &&
    (game.productCount ?? 1) > 0 &&
    isStorefrontProvider(game.provider) &&
    game.providerFamily === family
  );
}

/**
 * Busca categorías por el ID normalizado que genera la sincronización.
 * Firestore recorre únicamente los prefijos solicitados (`co-…` y `fz-…`); no
 * descarga el catálogo completo para buscarlo en el teléfono.
 *
 * El cursor es el id del último documento devuelto. Los rangos se recorren en
 * orden de id (`co-` < `fz-`), así que un cursor de un rango posterior salta
 * los anteriores y uno de un rango anterior empieza el siguiente desde cero:
 * ninguna categoría se repite ni se pierde entre páginas.
 */
export async function searchStorefrontGamesByFamily(
  family: FazerFamily,
  search: string,
  options: { cursor?: string; limit: number }
): Promise<Page<Game>> {
  const slug = slugify(search);
  const prefixes = STOREFRONT_PROVIDERS.map((provider) => `${STOREFRONT_ID_PREFIXES[provider]}${family}-${slug}`).sort();
  const batchSize = Math.max(options.limit + 1, 30);
  const items: Game[] = [];

  for (const prefix of prefixes) {
    if (items.length > options.limit) break;
    const end = `${prefix}\uf8ff`;
    // El cursor ya pasó este rango completo.
    if (options.cursor && !options.cursor.startsWith(prefix) && options.cursor > end) continue;
    let after = options.cursor?.startsWith(prefix) ? options.cursor : undefined;
    let exhausted = false;

    while (items.length <= options.limit && !exhausted) {
      let query = games()
        .orderBy(FieldPath.documentId())
        .endAt(end)
        .limit(batchSize);
      query = after ? query.startAfter(after) : query.startAt(prefix);
      const snap = await query.get();
      exhausted = snap.empty || snap.size < batchSize;
      for (const doc of snap.docs) {
        after = doc.id;
        const game = { id: doc.id, ...doc.data() } as Game;
        if (isListedStorefrontGame(game, family)) {
          items.push(game);
          if (items.length > options.limit) break;
        }
      }
    }
  }

  return {
    items: items.slice(0, options.limit),
    nextCursor: items.length > options.limit ? items[options.limit - 1].id : null,
  };
}

/** Lee sólo una familia activa del catálogo sincronizado (FazerCards y Central One). */
export async function listStorefrontGamesByFamily(
  family: FazerFamily,
  limit?: number
): Promise<Game[]> {
  // `in` usa el mismo índice compuesto que la igualdad (provider, providerFamily,
  // active, sortOrder, __name__): no hace falta un índice nuevo.
  let query = games()
    .where('provider', 'in', [...STOREFRONT_PROVIDERS])
    .where('providerFamily', '==', family)
    .where('active', '==', true)
    .orderBy('sortOrder', 'asc')
    .orderBy(FieldPath.documentId(), 'asc');
  if (limit !== undefined) query = query.limit(limit * 3);
  const snap = await query.get();
  const visible = snap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }) as Game)
    .filter((game) => (game.productCount ?? 1) > 0);
  return limit !== undefined ? visible.slice(0, limit) : visible;
}

/** Portada: mantiene las categorías principales visibles sin leer la familia completa. */
export async function listStorefrontHomeGamesByFamily(family: FazerFamily, limit: number): Promise<Game[]> {
  const [firstPage, ...pinned] = await Promise.all([
    listStorefrontGamesByFamily(family, limit),
    ...(HOME_PRIORITY[family] ?? []).map(async (id) => {
      const snap = await games().doc(id).get();
      if (!snap.exists) return null;
      const game = { id: snap.id, ...snap.data() } as Game;
      const accepted = id === INEFABLE_FREE_FIRE_ID || id === 'freefire-id' || (game.manual && game.provider === 'inefable')
        ? family === 'topup' && (game.provider ?? 'inefable') === 'inefable'
        : isStorefrontProvider(game.provider) && game.providerFamily === family;
      return game.active && (game.productCount ?? 1) > 0 && accepted ? game : null;
    }),
  ]);
  const unique = new Map([...firstPage, ...pinned.filter((game): game is Game => Boolean(game))].map((game) => [game.id, game]));
  return [...unique.values()]
    .sort(compareCatalogGames)
    .slice(0, limit);
}

/**
 * Incrementa las compras registradas de un juego/gift card cuando una compra se completa con éxito.
 */
export async function incrementGameSales(gameId: string): Promise<void> {
  if (!gameId) return;
  try {
    const gameRef = games().doc(gameId);
    await gameRef.update({
      salesCount: FieldValue.increment(1),
    });
  } catch (err) {
    // Si el documento no existe o falla la actualización, no bloquea el flujo principal
  }
}

/**
 * Juegos creados a mano desde el panel que despachan por Inefable.
 *
 * Las listas de la tienda principal sólo consultan el catálogo sincronizado
 * (`provider in ['fazercards','centralone']`), así que estos juegos no
 * aparecerían aunque estén activos. Son pocos, por eso se leen por el flag
 * `manual` (índice simple) y se filtran en memoria. Siempre son recargas, así
 * que sólo entran en la familia `topup`.
 */
export async function listManualInefableGames(): Promise<Game[]> {
  const snap = await games().where('manual', '==', true).get();
  return snap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }) as Game)
    .filter(
      (game) =>
        game.active &&
        game.provider !== 'fazercards' &&
        game.provider !== 'inefable' &&
        (!game.providerFamily || game.providerFamily === 'topup')
    )
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id));
}

export async function listManualGamesByFamily(family: FazerFamily): Promise<Game[]> {
  const snap = await games().where('manual', '==', true).get();
  return snap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }) as Game)
    .filter((game) => game.active && game.providerFamily === family)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id));
}

/**
 * Cuenta categorías visibles sin leer cada documento del catálogo.
 *
 * Una sola agregación con `in`: cada juego cuenta una vez aunque haya dos
 * proveedores. Los juegos de Inefable (Free Fire y manuales) no entran aquí;
 * los suma `GET /catalog`, que es quien los añade a la lista.
 */
export async function countStorefrontGamesByFamily(family: FazerFamily): Promise<number> {
  const result = await games().where('provider', 'in', [...STOREFRONT_PROVIDERS]).where('providerFamily', '==', family)
    .where('active', '==', true).count().get();
  return result.data().count;
}

/** Lista una familia con cursor para que el catálogo grande no se lea completo. */
export async function pageStorefrontGamesByFamily(
  family: FazerFamily,
  options: { cursor?: string; limit: number }
): Promise<Page<Game>> {
  const query = games()
    .where('provider', 'in', [...STOREFRONT_PROVIDERS])
    .where('providerFamily', '==', family)
    .where('active', '==', true);
  const page = await paginate(
    query,
    { orderBy: 'sortOrder', direction: 'asc', cursor: options.cursor, limit: options.limit, withTotal: !options.cursor },
    (id, data) => ({ id, ...data }) as Game
  );
  return {
    ...page,
    items: page.items.filter((game) => (game.productCount ?? 1) > 0),
  };
}

// Nombres anteriores, cuando el catálogo .com era sólo FazerCards. Se conservan
// como alias para no romper a quien los importe; ya cubren ambos proveedores.
export const searchFazerGamesByFamily = searchStorefrontGamesByFamily;
export const listFazerGamesByFamily = listStorefrontGamesByFamily;
export const listFazerHomeGamesByFamily = listStorefrontHomeGamesByFamily;
export const countFazerGamesByFamily = countStorefrontGamesByFamily;
export const pageFazerGamesByFamily = pageStorefrontGamesByFamily;

export async function getGame(gameId: string): Promise<Game> {
  const snap = await games().doc(gameId).get();
  if (!snap.exists) throw notFound('Ese juego no existe.');
  return { id: snap.id, ...snap.data() } as Game;
}

/**
 * Orden en que se muestran los productos de un juego.
 *
 * Se ordena por la CANTIDAD de moneda que entrega cada uno, de menor a mayor.
 * Antes mandaba un número puesto a mano (`sortOrder`) y eso se desordenaba solo:
 * cada producto creado desde el panel nacía con 99 y caía al final, así que un
 * combo de 200 aparecía después del paquete de 5.000. Ordenar por lo que el
 * cliente compara —cuántos diamantes recibe— no hay que mantenerlo nunca.
 *
 * Dos matices:
 *  - Los combos entran donde les toca por su cantidad, no en un bloque aparte:
 *    100, 200, 310… es como los busca el jugador.
 *  - Los especiales (pases, tarjetas) no son una cantidad de moneda comparable,
 *    así que van al final ordenados por precio.
 *
 * `sortOrder` sobrevive sólo para desempatar dos productos con la misma
 * cantidad.
 */
export function compareProducts(a: Product, b: Product): number {
  const aSpecial = a.kind === 'special' ? 1 : 0;
  const bSpecial = b.kind === 'special' ? 1 : 0;
  if (aSpecial !== bSpecial) return aSpecial - bSpecial;

  const aLevelUp = a.kind === 'level_up' ? 1 : 0;
  const bLevelUp = b.kind === 'level_up' ? 1 : 0;
  if (aLevelUp !== bLevelUp) return aLevelUp - bLevelUp;

  if (aLevelUp === 1) {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.priceUsd - b.priceUsd;
  }

  if (aSpecial === 1) {
    if (a.priceUsd !== b.priceUsd) return a.priceUsd - b.priceUsd;
    return a.sortOrder - b.sortOrder;
  }

  const totalA = a.amount + a.bonus;
  const totalB = b.amount + b.bonus;
  if (totalA !== totalB) return totalA - totalB;

  return a.sortOrder - b.sortOrder;
}

export const ROBLOX_POR_USUARIO_GAME_ID = 'co-topup-roblox-por-usuario-global';

/**
 * Normaliza la etiqueta visible de edad en paquetes de Roblox por usuario:
 * `200 Robux (U18)` → `200 Robux (-18)`, `200 Robux U18` → `200 Robux -18`.
 * Mantiene intactos `18+`, IDs del proveedor y cualquier otro juego.
 */
export function normalizeRobloxProductDisplayName(name: string, gameId?: string | null): string {
  if (gameId !== ROBLOX_POR_USUARIO_GAME_ID) return name;
  return name.replace(/\bU18\b/gi, '-18');
}

/**
 * Producto con los campos que pueden faltar ya resueltos.
 *
 * `manualFlow` se añadió después, así que los productos creados antes no lo
 * tienen. Se resuelve al leer y no con una migración obligatoria para que un
 * documento viejo nunca llegue al checkout con el campo en `undefined`.
 */
function toProduct(id: string, data: FirebaseFirestore.DocumentData): Product {
  const gameId = typeof data.gameId === 'string' ? data.gameId : undefined;
  const rawName = typeof data.name === 'string' ? data.name : undefined;
  return {
    id,
    ...data,
    ...(rawName !== undefined
      ? { name: normalizeRobloxProductDisplayName(rawName, gameId) }
      : {}),
    manualFlow: (data.manualFlow as Product['manualFlow'] | undefined) ?? 'notify',
  } as Product;
}

export async function listProducts(
  options: { gameId?: string; onlyActive?: boolean } = {}
): Promise<Product[]> {
  const snap = options.gameId
    ? await products().where('gameId', '==', options.gameId).get()
    : await products().get();

  const all = snap.docs.map((doc) => toProduct(doc.id, doc.data()));
  const filtered = options.onlyActive ? all.filter((product) => product.active) : all;

  // Los productos de juegos distintos no se comparan entre sí: primero se
  // agrupan por juego y dentro de cada uno se ordena por cantidad.
  return filtered.sort((a, b) =>
    a.gameId === b.gameId ? compareProducts(a, b) : a.gameId.localeCompare(b.gameId)
  );
}

export async function getProduct(productId: string): Promise<Product> {
  const snap = await products().doc(productId).get();
  if (!snap.exists) throw notFound('Ese producto no existe.');
  return toProduct(snap.id, snap.data() ?? {});
}

/**
 * Quita del producto todo lo que el cliente no debe ver: el costo del proveedor,
 * la configuración de llamadas al API y metadatos internos/diagnósticos de proveedor.
 */
export function toPublicProduct(product: Product, rate: number, roundToBs: number): PublicProduct {
  const {
    costUsd: _costUsd,
    calls: _calls,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    providerOfferId: _providerOfferId,
    providerSku: _providerSku,
    centralOneProductId: _centralOneProductId,
    centralOneExtra: _centralOneExtra,
    centralOneLinkedAt: _centralOneLinkedAt,
    consecutiveDispatchFailures: _consecutiveDispatchFailures,
    providerPauseReason: _providerPauseReason,
    providerPausedUntil: _providerPausedUntil,
    ...rest
  } = product as Product & {
    centralOneProductId?: unknown;
    consecutiveDispatchFailures?: unknown;
    providerPauseReason?: unknown;
    providerPausedUntil?: unknown;
  };
  void _costUsd;
  void _calls;
  void _createdAt;
  void _updatedAt;
  void _providerOfferId;
  void _providerSku;
  void _centralOneProductId;
  void _centralOneExtra;
  void _centralOneLinkedAt;
  void _consecutiveDispatchFailures;
  void _providerPauseReason;
  void _providerPausedUntil;

  const name = normalizeRobloxProductDisplayName(product.name ?? '', product.gameId);
  const notice = product.regionNotice || extractPackageRegionNotice(name) || undefined;
  const badge =
    typeof product.stock === 'number' &&
    product.stock > 0 &&
    product.stock < 999_999 &&
    (product.badge === 'LIMITADO' || !product.badge)
      ? `${product.stock} en stock`
      : product.badge;

  return {
    ...rest,
    name,
    badge,
    regionNotice: notice,
    priceBs: usdToBs(product.priceUsd, rate, roundToBs),
  };
}

/**
 * Juego tal como lo consume la tienda: con `playerFields` siempre resuelto.
 *
 * Así la interfaz no tiene que repetir la lógica de compatibilidad con los
 * juegos que se crearon cuando sólo existía un campo de ID.
 */
type KnownCurrency = { label: string; iconUrl: string };

const FREE_FIRE_CURRENCY: KnownCurrency = { label: 'Diamantes', iconUrl: '/coins/diamante-freefire.svg' };
const BLOOD_STRIKE_CURRENCY: KnownCurrency = { label: 'Oro', iconUrl: '/coins/gold-bloodstrike.svg' };
const MLBB_CURRENCY: KnownCurrency = { label: 'Diamantes', iconUrl: '/coins/diamante-mlbb.svg' };
const HOK_CURRENCY: KnownCurrency = { label: 'Tokens', iconUrl: '/coins/token-hok.svg' };
const MARVEL_CURRENCY: KnownCurrency = { label: 'Lattice', iconUrl: '/coins/lattice-marvel.svg' };

const KNOWN_CURRENCY_BY_ID: Record<string, KnownCurrency> = {
  [INEFABLE_FREE_FIRE_ID]: FREE_FIRE_CURRENCY,
  'freefire-id': FREE_FIRE_CURRENCY,
  'fz-topup-blood-strike': BLOOD_STRIKE_CURRENCY,
  'fz-topup-mobile-legends-global': MLBB_CURRENCY,
  'fz-topup-honor-of-kings': HOK_CURRENCY,
  'fz-topup-marvel-rivals': MARVEL_CURRENCY,
};

/**
 * Los ids de Central One salen del `product_family_id` del proveedor y no se
 * conocen de antemano (`co-topup-free-fire-latam`, `co-topup-blood-strike-global`…),
 * así que su moneda se reconoce por el nombre. Sólo aplica a sus recargas:
 * una gift card «Free Fire» no entrega diamantes con ese icono.
 */
const KNOWN_CURRENCY_BY_NAME: Array<[RegExp, KnownCurrency]> = [
  [/free\s*fire/i, FREE_FIRE_CURRENCY],
  [/blood\s*strike/i, BLOOD_STRIKE_CURRENCY],
  [/mobile\s*legends|\bmlbb\b/i, MLBB_CURRENCY],
  [/honor\s*of\s*kings/i, HOK_CURRENCY],
  [/marvel\s*rivals/i, MARVEL_CURRENCY],
];

export function knownCurrencyFor(game: Pick<Game, 'id' | 'name' | 'provider' | 'providerFamily'>): KnownCurrency | undefined {
  const byId = KNOWN_CURRENCY_BY_ID[game.id];
  if (byId) return byId;
  if (game.provider !== 'centralone' || (game.providerFamily ?? 'topup') !== 'topup') return undefined;
  const name = game.name ?? '';
  return KNOWN_CURRENCY_BY_NAME.find(([pattern]) => pattern.test(name))?.[1];
}

export function toPublicGame(game: Game): Game {
  const {
    liveOfferIds: _liveOfferIds,
    consecutiveDispatchFailures: _consecutiveDispatchFailures,
    providerPauseReason: _providerPauseReason,
    providerPausedUntil: _providerPausedUntil,
    centralOneProductId: _centralOneProductId,
    centralOneExtra: _centralOneExtra,
    centralOneLinkedAt: _centralOneLinkedAt,
    providerOfferId: _providerOfferId,
    ...publicGame
  } = game as Game & {
    consecutiveDispatchFailures?: unknown;
    providerPauseReason?: unknown;
    providerPausedUntil?: unknown;
    centralOneProductId?: unknown;
    centralOneExtra?: unknown;
    centralOneLinkedAt?: unknown;
    providerOfferId?: unknown;
  };
  void _liveOfferIds;
  void _consecutiveDispatchFailures;
  void _providerPauseReason;
  void _providerPausedUntil;
  void _centralOneProductId;
  void _centralOneExtra;
  void _centralOneLinkedAt;
  void _providerOfferId;
  const known = knownCurrencyFor(publicGame);
  const currentIconUrl = publicGame.currencyIconUrl?.trim() ?? '';
  const expiredCanvaIcon = publicGame.id === INEFABLE_FREE_FIRE_ID && currentIconUrl.includes('media.canva.com');
  const regionInfo = resolveRegionInfo(publicGame.region, publicGame.name, publicGame.shortName);

  return {
    ...publicGame,
    regionCode: publicGame.regionCode || regionInfo.regionCode,
    regionLabel: publicGame.regionLabel || regionInfo.regionLabel,
    regionBadge: publicGame.regionBadge || regionInfo.regionBadge,
    isRegionRestricted: typeof publicGame.isRegionRestricted === 'boolean' ? publicGame.isRegionRestricted : regionInfo.isRegionRestricted,
    regionWarning: publicGame.regionWarning || regionInfo.regionWarning,
    playerFields: resolvePlayerFields(publicGame),
    // «Recargas» es la etiqueta genérica de las sincronizaciones; un juego de
    // Central One recién creado puede llegar además sin etiqueta. Lo que el
    // admin escriba a mano siempre manda.
    currencyLabel:
      known && (publicGame.currencyLabel === 'Recargas' || (publicGame.provider === 'centralone' && !publicGame.currencyLabel?.trim()))
        ? known.label
        : publicGame.currencyLabel,
    currencyIconUrl: expiredCanvaIcon ? known?.iconUrl ?? '' : currentIconUrl || known?.iconUrl || '',
    validatesPlayerId: publicGame.validatesPlayerId ?? false,
  };
}

/** Comprobaciones antes de dejar comprar un producto. */
export function assertPurchasable(product: Product, game: Game): void {
  if (!product.active) throw failedPrecondition('Ese producto no está disponible ahora.');
  if (!game.active) throw failedPrecondition('Ese juego no está disponible ahora.');
  if (product.stock !== null && product.stock <= 0) {
    throw failedPrecondition('Ese producto está agotado.');
  }
  if (product.fulfillment === 'auto' && product.calls.length === 0) {
    throw failedPrecondition(
      'Ese producto está mal configurado. Avísale al soporte, por favor.'
    );
  }
}

/**
 * Máximo de unidades por orden.
 *
 * Una recarga de Central One a un mismo jugador no se multiplica: cada unidad
 * sería un pedido aparte al proveedor y un pase o una subida de nivel repetida
 * falla (o se cobra dos veces). Las gift cards sí admiten varias unidades, con
 * el tope de stock que ya revisa `createOrder`. El resto conserva el tope
 * general de la ruta.
 *
 * El tope se limita al catálogo nuevo: los juegos `co-*` que crea la
 * sincronización y los extras que ella misma cuelga de Free Fire
 * (`centralOneExtra`). Los productos sembrados de Central One en juegos de
 * Inefable (oro de `blood-strike`, `ff-co-nivel-*`, `ff-m-pase-booyah`) ya se
 * vendían de a varias unidades —cada una sale con su llave y `quantity: 1`—
 * y no deben cambiar con la migración.
 */
/**
 * Determina si un producto es un pase único de temporada o una subida de nivel
 * no repetible (se limitan a 1 unidad por orden porque una segunda unidad al mismo
 * jugador fallaría en el proveedor con `not_eligible` o cobraría doble).
 *
 * Los paquetes de moneda (diamantes, oro) y las tarjetas acumulables
 * (semanales, mensuales) permiten hasta 10 unidades por orden.
 */
export function isNonRepeatablePass(product: {
  id: string;
  name?: string;
  kind?: string;
  isUnique?: boolean;
  stackable?: boolean;
  maxOrderQuantity?: number | null;
}): boolean {
  if (product.isUnique === true || product.stackable === false || product.maxOrderQuantity === 1) {
    return true;
  }
  if (product.kind === 'level_up' || (product.kind as string) === 'pass') {
    return true;
  }

  const id = product.id.toLowerCase();
  const name = (product.name || '').toLowerCase();

  // Las tarjetas semanales y mensuales son acumulables (extienden días de suscripción)
  if (name.includes('tarjeta') || id.includes('tarjeta')) {
    return false;
  }
  if (name.includes('semanal') || id.includes('semanal') || name.includes('mensual') || id.includes('mensual')) {
    return false;
  }

  // Pases únicos por temporada, paquetes de nivel y membresías/suscripciones no acumulables
  if (id.includes('booyah') || name.includes('booyah')) {
    return true;
  }
  if (id.includes('pase') || name.includes('pase')) {
    return true;
  }
  if (id.includes('battle-pass') || name.includes('battle pass') || id.includes('battle_pass')) {
    return true;
  }
  if (
    id.includes('membresia') ||
    id.includes('membresía') ||
    name.includes('membresia') ||
    name.includes('membresía') ||
    id.includes('suscripcion') ||
    id.includes('suscripción') ||
    name.includes('suscripcion') ||
    name.includes('suscripción') ||
    name.includes('subida de nivel') ||
    name.includes('paquete de nivel') ||
    name.includes('level up') ||
    id.includes('level_up') ||
    id.includes('level-up')
  ) {
    return true;
  }

  return false;
}

export function maxOrderQuantity(product: Product, game: Game): number | null {
  if (typeof product.maxOrderQuantity === 'number' && Number.isInteger(product.maxOrderQuantity) && product.maxOrderQuantity >= 1) {
    return product.maxOrderQuantity;
  }
  if (product.isUnique === true || product.stackable === false) {
    return 1;
  }
  const family = game.providerFamily ?? 'topup';
  if (family === 'gift_card' || family === 'game_key') return null;
  if (isNonRepeatablePass(product)) return 1;
  return null;
}

/** Oferta de Central One con la que se puede consultar `POST /player/validate`. */
export interface CentralOneValidationTarget {
  product: Product;
  /** `product_id` de Central One. */
  productId: string;
  /** Claves de `target_payload` que declara la oferta, en orden. */
  targetFields: string[];
}

function toValidationTarget(product: Product, game: Game): CentralOneValidationTarget | null {
  if (product.gameId !== game.id || !product.active || product.providerRemoved === true) return null;
  if (product.fulfillment !== 'auto') return null;
  const call = product.calls?.[0];
  if ((call?.provider ?? product.provider ?? game.provider) !== 'centralone') return null;
  const productId = String(product.providerOfferId ?? call?.packageId ?? '').trim();
  if (!productId) return null;
  // Producto (lo protege del PATCH del panel) → call → campos del juego, que en
  // los juegos de Central One usan las mismas claves que el proveedor.
  const targetFields = Array.isArray(product.targetFields)
    ? product.targetFields
    : Array.isArray(call?.targetFields)
      ? call.targetFields
      : resolvePlayerFields(game).map((field) => field.key);
  return { product, productId, targetFields };
}

/**
 * Elige la oferta con la que validar el ID en un juego de Central One: la que
 * eligió el comprador si sirve; si no, la primera activa en el orden de la
 * tienda (los paquetes de moneda más baratos van primero, que son los que
 * Central One suele cubrir). La cuenta del jugador es la misma para todas las
 * ofertas del juego, así que cualquiera vale. Función pura.
 */
export function pickCentralOneValidationTarget(
  game: Game,
  list: Product[],
  preferredProductId?: string | null
): CentralOneValidationTarget | null {
  if (preferredProductId) {
    const chosen = list.find((product) => product.id === preferredProductId);
    const target = chosen ? toValidationTarget(chosen, game) : null;
    if (target) return target;
  }
  for (const product of list) {
    const target = toValidationTarget(product, game);
    if (target) return target;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Campos que el juego le pide al comprador
// ---------------------------------------------------------------------------

const ID_KEYS = new Set([
  'player_id',
  'game_user_id',
  'user_id',
  'uid',
  'account_id',
  'character_id',
  'open_id',
  'role_id',
  'playerid',
  'userid',
]);

const SERVER_KEYS = new Set([
  'server_id',
  'zone_id',
  'game_zone_id',
  'server',
  'zone',
  'game_server_id',
  'region',
  'serverid',
  'zoneid',
]);

export function sanitizePlayerFields(fields: PlayerField[]): PlayerField[] {
  if (!Array.isArray(fields) || fields.length <= 1) return fields;

  let seenId = false;
  let seenServer = false;
  const sanitized: PlayerField[] = [];

  for (const field of fields) {
    const key = (field.key || '').toLowerCase();
    const label = (field.label || '').toLowerCase();
    const isId =
      ID_KEYS.has(key) ||
      label.includes('id de jugador') ||
      label.includes('id del jugador') ||
      label === 'player id' ||
      label === 'user id' ||
      label === 'uid';
    const isServer =
      SERVER_KEYS.has(key) ||
      label.includes('servidor / zone id') ||
      label.includes('zone id');

    if (isId) {
      if (seenId) continue;
      seenId = true;
    } else if (isServer) {
      if (seenServer) continue;
      seenServer = true;
    }

    // Normaliza etiquetas crudas del proveedor y patrones numéricos heredados en Roblox por usuario.
    if (/^username\s+roblox$/i.test(field.label?.trim() || '')) {
      sanitized.push({
        ...field,
        label: 'Usuario de Roblox',
        placeholder:
          /^username\s+roblox$/i.test(field.placeholder?.trim() || '') ||
          /^usuario\s+de\s+roblox$/i.test(field.placeholder?.trim() || '') ||
          !field.placeholder
            ? 'Ej.: Builderman (sin @)'
            : field.placeholder,
        pattern: field.pattern === '^\\d{1,30}$' || !field.pattern ? '^[A-Za-z0-9_.]{3,30}$' : field.pattern,
      });
      continue;
    }
    if (/verifikasi\s+2\s+langkah/i.test(field.label?.trim() || '')) {
      sanitized.push({
        ...field,
        label: '¿Verificación en 2 pasos activa?',
        placeholder: !field.placeholder || /verifikasi\s+2\s+langkah/i.test(field.placeholder) ? 'Selecciona una opción' : field.placeholder,
        options: Array.isArray(field.options)
          ? field.options.map((opt) => ({
              value: opt.value,
              label: opt.value.toLowerCase() === 'si' || /s[ií]\s*\/\s*yes/i.test(opt.label) ? 'Sí, la tengo activa' : opt.label,
            }))
          : field.options,
      });
      continue;
    }

    sanitized.push(field);
  }

  return sanitized;
}

/**
 * Lista de campos del juego, reconstruyendo uno solo para los juegos antiguos.
 *
 * Los juegos creados antes de que existiera `playerFields` sólo tienen las tres
 * propiedades sueltas del ID. Resolverlos aquí evita tener que migrar Firestore
 * y que un documento sin migrar rompa el checkout.
 */
export function resolvePlayerFields(game: Game): PlayerField[] {
  if (game.requiresPlayerData === false) return [];
  const declared = sanitizePlayerFields(Array.isArray(game.playerFields) ? game.playerFields : []);

  const isBs =
    game.id === 'blood-strike' ||
    game.id?.includes('blood-strike') ||
    game.id?.includes('bloodstrike') ||
    game.name?.toLowerCase().includes('blood strike') ||
    game.shortName?.toLowerCase().includes('blood strike');

  if (isBs) {
    const first = declared[0];
    return [
      {
        key: first?.key || 'game_user_id',
        label: first?.label || 'ID de jugador',
        pattern: first?.pattern || '^\\d{1,30}$',
        help: first?.help || 'El ID de Blood Strike tiene entre 8 y 12 dígitos, sólo números.',
        placeholder: first?.placeholder || 'Ej: 3363122817',
        type: first?.type || 'text',
        providerField: 'player_id',
        required: true,
        sensitive: false,
      },
    ];
  }

  // Los juegos de Central One ya traen sus campos del `target_schema` del
  // proveedor (claves, etiquetas, opciones de servidor): forzar aquí el molde
  // «User ID / Zone ID» de MLBB pisaría lo que pide el producto real.
  const validation = game.provider === 'centralone' ? null : resolveFazerValidationCategory(game);
  if (
    validation?.categoryId === 'mobile_legends' ||
    validation?.categoryId === 'magic_chess_gogo_global' ||
    validation?.categoryId === 'magic_chess_gogo_ru'
  ) {
    const first = declared[0];
    const second = declared[1];
    return [
      {
        key: first?.key || 'player_id',
        label: 'User ID',
        pattern: first?.pattern || '^\\d{6,12}$',
        help: first?.help || 'Tu User ID del juego.',
        placeholder: first?.placeholder || 'Ej: 123456789',
        type: first?.type || 'number',
        providerField: first?.providerField || 'player_id',
        required: true,
        sensitive: false,
      },
      {
        key: second?.key || 'server_id',
        label: 'Zone ID',
        pattern: second?.pattern || '^\\d{3,6}$',
        help: second?.help || 'El Zone ID es el número entre paréntesis.',
        placeholder: second?.placeholder || 'Ej: 2345',
        type: second?.type || 'number',
        providerField: second?.providerField || 'player_id2',
        required: true,
        sensitive: false,
      },
      ...declared.slice(2),
    ];
  }

  if (declared.length > 0) return declared;

  return [
    {
      ...DEFAULT_PLAYER_FIELD,
      label: game.playerIdLabel || DEFAULT_PLAYER_FIELD.label,
      pattern: game.playerIdPattern || DEFAULT_PLAYER_FIELD.pattern,
      help: game.playerIdHelp || DEFAULT_PLAYER_FIELD.help,
    },
  ];
}

function compile(pattern: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch {
    // Patrón mal escrito en el panel: se cae al del documento técnico en vez de
    // dejar pasar cualquier cosa.
    return /^\d{8,12}$/;
  }
}

export interface ResolvedPlayerData {
  /** Valor que viaja como `player_id`. */
  playerId: string;
  /** Valor que viaja como `player_id2`, si el juego declara uno. */
  playerId2: string | null;
  /** Todos los valores, por clave de campo. */
  values: Record<string, string>;
}

/**
 * Valida los datos del comprador contra los campos del juego y resuelve a qué
 * campo del proveedor va cada uno.
 *
 * Acepta tanto el formato nuevo (`{ playerId, zoneId }`) como el viejo (sólo la
 * cadena del ID), porque una pestaña abierta antes del despliegue seguiría
 * mandando el formato anterior.
 */
export function resolvePlayerData(
  input: Record<string, string> | string,
  game: Game
): ResolvedPlayerData {
  const fields = resolvePlayerFields(game);
  // Gift cards y game keys se entregan como código: no piden datos de una
  // cuenta y la orden conserva campos vacíos de forma explícita.
  if (fields.length === 0) return { playerId: '', playerId2: null, values: {} };
  const raw =
    typeof input === 'string' ? { [fields[0]?.key ?? 'playerId']: input } : (input ?? {});

  const values: Record<string, string> = {};
  let playerId: string | null = null;
  let playerId2: string | null = null;

  const isRobloxUser = game.id === ROBLOX_POR_USUARIO_GAME_ID;

  for (const field of fields) {
    let value = (raw[field.key] ?? '').toString().trim();
    if (isRobloxUser && field.key === 'player_id' && value.startsWith('@')) {
      value = value.replace(/^@+/, '').trim();
    }

    if (!value) {
      if (field.required) {
        throw failedPrecondition(`Falta completar «${field.label}».`);
      }
      continue;
    }

    if (!compile(field.pattern).test(value)) {
      throw failedPrecondition(field.help || `El valor de «${field.label}» no es válido.`);
    }

    values[field.key] = value;
    if (field.providerField === 'player_id') playerId = value;
    if (field.providerField === 'player_id2') playerId2 = value;
  }

  // Ningún campo se marcó como `player_id`: se usa el primero para no dejar la
  // orden sin identificador principal.
  if (playerId === null) {
    playerId = values[fields[0]?.key ?? 'playerId'] ?? '';
  }

  if (!playerId) throw failedPrecondition('Falta el identificador de la cuenta a recargar.');

  return { playerId, playerId2, values };
}

/** Valida el ID del jugador contra el patrón definido en el juego. */
export function assertValidPlayerId(playerId: string, game: Game): void {
  const field = resolvePlayerFields(game)[0];
  if (!compile(field.pattern).test(playerId)) {
    throw failedPrecondition(field.help || 'El ID de jugador no tiene un formato válido.');
  }
}

/**
 * Recalcula `productCount` y `minPriceUsd` de un juego creado a mano.
 *
 * La portada de FazerCards lee ese resumen del juego en lugar de sus productos;
 * en los juegos sincronizados lo escribe la sincronización, en los manuales se
 * mantiene aquí cada vez que el panel toca uno de sus productos.
 */
export async function refreshManualGameSummary(gameId: string): Promise<void> {
  const ref = games().doc(gameId);
  const snap = await ref.get();
  if (snap.data()?.manual !== true) return;
  const active = await listProducts({ gameId, onlyActive: true });
  await ref.set(
    {
      productCount: active.length,
      minPriceUsd: active.length ? round(Math.min(...active.map((item) => item.priceUsd)), 2) : null,
      updatedAt: now(),
    },
    { merge: true }
  );
}

/**
 * Verifica en Firestore si el juego tiene al menos un paquete activo y vendible.
 * Sirve de respaldo cuando un juego no trae `productCount` precalculado.
 */
export async function hasSellableProducts(gameId: string): Promise<boolean> {
  const snap = await products()
    .where('gameId', '==', gameId)
    .where('active', '==', true)
    .limit(10)
    .get();
  return snap.docs.some((doc) => {
    const p = doc.data() as Partial<Product>;
    return (
      typeof p.priceUsd === 'number' &&
      Number.isFinite(p.priceUsd) &&
      p.priceUsd > 0 &&
      p.providerRemoved !== true &&
      p.adminDisabled !== true &&
      (p.stock === null || p.stock === undefined || p.stock > 0)
    );
  });
}

/**
 * Recalcula `productCount`, `minPriceUsd`, `liveOfferIds` y la visibilidad
 * automática de los juegos de Central One tras cambios por webhook o fallos de despacho.
 */
export async function refreshCentralOneGameSummaries(gameIds: string[]): Promise<void> {
  const { isProductDispatchPaused } = await import('./centralOne');
  const uniqueIds = [...new Set(gameIds.map((id) => id.trim()).filter(Boolean))];
  for (const gameId of uniqueIds) {
    const gameRef = games().doc(gameId);
    const [gameSnap, prodSnap] = await Promise.all([
      gameRef.get(),
      products().where('gameId', '==', gameId).get(),
    ]);
    if (!gameSnap.exists) continue;
    const gameData = gameSnap.data() as Partial<Game> | undefined;
    if (gameData?.manual === true) continue;
    const isCentralOneGame = gameData?.provider === 'centralone' || gameId.startsWith('co-');

    const nowMs = Date.now();
    const available: Product[] = [];
    const liveOfferIds = new Set<string>();
    for (const doc of prodSnap.docs) {
      const p = doc.data() as Product;
      if (p.adminDisabled !== true && p.providerRemoved !== true) {
        for (const call of p.calls ?? []) {
          if ((call.provider ?? p.provider) === 'centralone' && call.packageId) {
            liveOfferIds.add(String(call.packageId));
          }
        }
        if (p.providerOfferId) liveOfferIds.add(String(p.providerOfferId));
      }
      if (
        p.active === true &&
        p.adminDisabled !== true &&
        p.providerRemoved !== true &&
        !isProductDispatchPaused(p, nowMs) &&
        (p.stock === null || p.stock === undefined || p.stock > 0)
      ) {
        available.push(p);
      }
    }

    const prices = available
      .map((item) => Number(item.priceUsd))
      .filter((price) => Number.isFinite(price) && price > 0);
    const patch: Record<string, unknown> = {
      productCount: available.length,
      minPriceUsd: prices.length ? round(Math.min(...prices), 2) : null,
      liveOfferIds: [...liveOfferIds],
      updatedAt: now(),
    };
    if (isCentralOneGame) {
      if (available.length === 0) {
        if (gameData?.active !== false) {
          patch.active = false;
          patch.hiddenReason = 'out_of_stock';
        }
      } else if (gameData?.active === false && gameData?.hiddenReason === 'out_of_stock') {
        patch.active = true;
        patch.hiddenReason = null;
      }
    }

    await gameRef.set(patch, { merge: true });
  }
  invalidateCatalogCache();
}

/** Descuenta stock tras una venta. Ignora los productos de stock ilimitado. */
export async function decrementStock(productId: string, quantity: number): Promise<void> {
  const ref = products().doc(productId);
  const snap = await ref.get();
  const stock = snap.data()?.stock as number | null | undefined;
  if (stock === null || stock === undefined) return;

  await ref.set({ stock: Math.max(0, stock - quantity), updatedAt: now() }, { merge: true });
}

/**
 * Recalcula el precio de venta de varios productos a partir de su costo y un
 * margen. Es la herramienta del panel para reaccionar a un cambio de costos del
 * proveedor sin editar producto por producto.
 *
 * En las ofertas que mantiene la sync de Central One el precio nuevo queda
 * fijado (`priceLocked`), igual que al editarlo a mano (D6): si no, la
 * siguiente sync lo devolvía al margen por defecto sin avisar. Se escribe en
 * lotes de 400: un recálculo de todo el catálogo pasa de miles de productos.
 */
export async function repriceProducts(options: {
  marginPercent: number;
  roundToUsd: number;
  gameId?: string;
  onlyIds?: string[];
}): Promise<{ updated: number; changes: Array<{ id: string; from: number; to: number }> }> {
  const [all, allGames, config] = await Promise.all([
    listProducts({ gameId: options.gameId }),
    listGames(),
    getConfig(),
  ]);
  const gameMap = new Map(allGames.map((g) => [g.id, g]));
  const nonDirectRule = normalizeNonDirectPricing(config.nonDirectPricing);
  const target = options.onlyIds?.length
    ? all.filter((product) => options.onlyIds!.includes(product.id))
    : all;

  const changes: Array<{ id: string; from: number; to: number }> = [];
  const timestamp = now();
  let batch = products().firestore.batch();
  let pending = 0;

  for (const product of target) {
    const game = gameMap.get(product.gameId);
    const resolved = resolveProductPriceWithRule({
      costUsd: product.costUsd,
      marginPercent: options.marginPercent,
      roundToUsd: options.roundToUsd,
      pricingMode: product.pricingMode,
      fixedProfitUsd: product.fixedProfitUsd,
      priceLocked: product.priceLocked === true,
      isDirectGame: isDirectRechargeGame(game, product),
      nonDirectPricing: nonDirectRule,
    });
    const next = resolved.priceUsd;
    const modeChanged =
      resolved.pricingModeUsed === 'non_direct_tiered_profit' &&
      product.pricingMode !== 'non_direct_tiered_profit';
    if (round(next, 4) === round(product.priceUsd, 4) && !modeChanged) continue;

    changes.push({ id: product.id, from: product.priceUsd, to: next });
    const syncedCentralOne = product.provider === 'centralone' && Boolean(product.providerSyncedAt);
    const patch: Record<string, unknown> = {
      priceUsd: next,
      updatedAt: timestamp,
    };
    if (resolved.pricingModeUsed === 'non_direct_tiered_profit') {
      patch.pricingMode = 'non_direct_tiered_profit';
    } else if (syncedCentralOne && resolved.pricingModeUsed === 'markup_pct') {
      patch.priceLocked = true;
    }
    batch.set(products().doc(product.id), patch, { merge: true });
    pending += 1;
    if (pending >= 400) {
      await batch.commit();
      batch = products().firestore.batch();
      pending = 0;
    }
  }

  if (pending > 0) await batch.commit();
  invalidateCatalogCache();
  return { updated: changes.length, changes };
}

export interface NonDirectRepriceResult {
  dryRun: boolean;
  rule: NonDirectPricingRule;
  rate: number;
  evaluated: number;
  updated: number;
  skippedLocked: number;
  affectedGames: number;
  byFamily: Record<string, { skus: number; updated: number }>;
  byGame: Array<{ gameId: string; gameName: string; family: string; skus: number; updated: number; minPriceUsd: number | null }>;
  changes: Array<{
    id: string;
    gameId: string;
    gameName: string;
    name: string;
    costUsd: number;
    profitUsd: number;
    fromUsd: number;
    toUsd: number;
    toBs: number;
  }>;
}

/**
 * Recalcula en lote todos los productos activos no-directos (`!isDirectRechargeGame`)
 * con `costUsd > 0`, actualizando `priceUsd`, `priceBs`, `pricingMode` y el
 * `minPriceUsd` de cada juego afectado. Respeta overrides manuales bloqueados
 * (`pricingMode === 'fixed_profit_usd' && fixedProfitUsd > 0 && priceLocked === true`).
 */
export async function repriceNonDirectProducts(options: {
  dryRun?: boolean;
  rule?: NonDirectPricingRule;
} = {}): Promise<NonDirectRepriceResult> {
  const dryRun = Boolean(options.dryRun);
  const [config, gamesSnap, prodsSnap] = await Promise.all([
    getConfig({ fresh: true }),
    games().get(),
    products().where('active', '==', true).get(),
  ]);
  const rule = normalizeNonDirectPricing(options.rule ?? config.nonDirectPricing);
  const rate = config.rate.value;
  const roundToBs = config.pricing.roundToBs;

  const gameMap = new Map<string, Game>();
  for (const doc of gamesSnap.docs) {
    gameMap.set(doc.id, { id: doc.id, ...doc.data() } as Game);
  }

  const minPriceByGame = new Map<string, number>();
  const gameStats = new Map<string, { gameName: string; family: string; skus: number; updated: number }>();
  const byFamily: Record<string, { skus: number; updated: number }> = {};
  const changes: NonDirectRepriceResult['changes'] = [];

  let evaluated = 0;
  let updated = 0;
  let skippedLocked = 0;
  const affectedGameIds = new Set<string>();
  const timestamp = now();

  let batch = products().firestore.batch();
  let pending = 0;

  const flushBatch = async () => {
    if (dryRun || pending === 0) return;
    await batch.commit();
    batch = products().firestore.batch();
    pending = 0;
  };

  for (const doc of prodsSnap.docs) {
    const product = { id: doc.id, ...doc.data() } as Product & { priceBs?: number };
    const game = gameMap.get(product.gameId);
    if (!game) continue;
    if (isDirectRechargeGame(game, product)) continue;
    if (!(Number(product.costUsd) > 0)) continue;

    evaluated += 1;
    const family = game.providerFamily ?? 'other';
    if (!byFamily[family]) byFamily[family] = { skus: 0, updated: 0 };
    byFamily[family].skus += 1;

    const gs = gameStats.get(game.id) ?? {
      gameName: game.name,
      family,
      skus: 0,
      updated: 0,
    };
    gs.skus += 1;
    gameStats.set(game.id, gs);

    const hasLockedFixedOverride =
      product.pricingMode === 'fixed_profit_usd' &&
      typeof product.fixedProfitUsd === 'number' &&
      Number.isFinite(product.fixedProfitUsd) &&
      product.fixedProfitUsd > 0 &&
      product.priceLocked === true;

    let nextUsd = product.priceUsd;
    let profitUsd = round(product.priceUsd - product.costUsd, 2);
    let nextMode: Product['pricingMode'] = product.pricingMode;

    if (hasLockedFixedOverride) {
      skippedLocked += 1;
      profitUsd = round(product.fixedProfitUsd!, 2);
      nextUsd = round(product.costUsd + profitUsd, 2);
      nextMode = 'fixed_profit_usd';
    } else if (rule.enabled) {
      profitUsd = resolveNonDirectProfitUsd(product.costUsd, rule);
      nextUsd = round(product.costUsd + profitUsd, 2);
      nextMode = 'non_direct_tiered_profit';
    } else {
      const curMin = minPriceByGame.get(game.id);
      if (curMin === undefined || product.priceUsd < curMin) minPriceByGame.set(game.id, product.priceUsd);
      continue;
    }

    const nextBs = usdToBs(nextUsd, rate, roundToBs);
    const curMin = minPriceByGame.get(game.id);
    if (curMin === undefined || nextUsd < curMin) minPriceByGame.set(game.id, nextUsd);

    const needsWrite =
      round(nextUsd, 2) !== round(product.priceUsd, 2) ||
      product.pricingMode !== nextMode ||
      product.priceBs !== nextBs;

    if (!needsWrite) continue;

    updated += 1;
    byFamily[family].updated += 1;
    gs.updated += 1;
    affectedGameIds.add(game.id);

    changes.push({
      id: product.id,
      gameId: game.id,
      gameName: game.name,
      name: product.name,
      costUsd: product.costUsd,
      profitUsd,
      fromUsd: product.priceUsd,
      toUsd: nextUsd,
      toBs: nextBs,
    });

    if (!dryRun) {
      batch.set(
        products().doc(product.id),
        {
          priceUsd: nextUsd,
          priceBs: nextBs,
          pricingMode: nextMode,
          updatedAt: timestamp,
        },
        { merge: true }
      );
      pending += 1;
      if (pending >= 400) await flushBatch();
    }
  }

  // Actualiza `minPriceUsd` en cada juego afectado usando el mínimo de sus productos activos.
  for (const gameId of affectedGameIds) {
    const nextMin = minPriceByGame.get(gameId);
    if (nextMin === undefined) continue;
    const game = gameMap.get(gameId);
    if (game && game.minPriceUsd === nextMin) continue;
    if (!dryRun) {
      batch.set(games().doc(gameId), { minPriceUsd: nextMin, updatedAt: timestamp }, { merge: true });
      pending += 1;
      if (pending >= 400) await flushBatch();
    }
  }

  await flushBatch();
  if (!dryRun && (updated > 0 || affectedGameIds.size > 0)) {
    invalidateCatalogCache();
  }

  const byGame = [...gameStats.entries()]
    .map(([gameId, s]) => ({
      gameId,
      gameName: s.gameName,
      family: s.family,
      skus: s.skus,
      updated: s.updated,
      minPriceUsd: minPriceByGame.get(gameId) ?? null,
    }))
    .sort((a, b) => b.skus - a.skus);

  return {
    dryRun,
    rule,
    rate,
    evaluated,
    updated,
    skippedLocked,
    affectedGames: affectedGameIds.size,
    byFamily,
    byGame,
    changes: changes.slice(0, 200),
  };
}

const OUT_OF_STOCK_CACHE_TTL_MS = 15_000;
let outOfStockCoCache: { expiresAt: number; games: Game[]; inFlight: Promise<Game[]> | null } = {
  expiresAt: 0,
  games: [],
  inFlight: null,
};

/**
 * Indica si un juego de Central One fue ocultado automáticamente por agotado
 * temporal (sin haber sido apagado por el admin ni retirado del catálogo).
 */
export function isTemporarilyOutOfStockCentralOneGame(
  game: Pick<Game, 'provider' | 'active' | 'hiddenReason' | 'providerRemoved'>
): boolean {
  return (
    game.provider === 'centralone' &&
    game.active === false &&
    game.hiddenReason === 'out_of_stock' &&
    game.providerRemoved !== true
  );
}

/**
 * Lista los juegos de Central One ocultos temporalmente por `out_of_stock`
 * (caché ligera de 15 s) para que la tienda pública pueda reactivarlos en
 * tiempo real apenas el stock vivo vuelva a ser positivo.
 */
export async function listOutOfStockCentralOneGames(family?: FazerFamily): Promise<Game[]> {
  const nowMs = Date.now();
  let list: Game[];
  if (nowMs < outOfStockCoCache.expiresAt) {
    list = outOfStockCoCache.games;
  } else if (outOfStockCoCache.inFlight) {
    list = await outOfStockCoCache.inFlight;
  } else {
    outOfStockCoCache.inFlight = (async () => {
      try {
        const snap = await games()
          .where('provider', '==', 'centralone')
          .where('hiddenReason', '==', 'out_of_stock')
          .get();
        const items = snap.docs
          .map((doc) => ({ id: doc.id, ...doc.data() }) as Game)
          .filter((game) => isTemporarilyOutOfStockCentralOneGame(game));
        outOfStockCoCache.games = items;
        outOfStockCoCache.expiresAt = Date.now() + OUT_OF_STOCK_CACHE_TTL_MS;
        return items;
      } finally {
        outOfStockCoCache.inFlight = null;
      }
    })();
    list = await outOfStockCoCache.inFlight;
  }
  return family ? list.filter((game) => game.providerFamily === family) : list;
}

/**
 * Invalida la caché en memoria del catálogo para asegurar que cualquier
 * cambio en juegos o productos se refleje de inmediato en la tienda pública.
 */
export function invalidateCatalogCache(): void {
  outOfStockCoCache = { expiresAt: 0, games: [], inFlight: null };
  invalidatePublicCatalogCache();
}

/**
 * Elimina un juego y todos sus productos asociados en lotes WriteBatch
 * respetando el límite de operaciones de Firestore, e invalida la caché.
 */
export async function deleteGameCascade(gameId: string): Promise<{
  deleted: boolean;
  deletedProducts: number;
  gameName: string;
}> {
  const gameSnap = await games().doc(gameId).get();
  if (!gameSnap.exists) {
    throw notFound('Ese juego no existe.');
  }
  const gameData = gameSnap.data() as Game | undefined;
  const gameName = gameData?.name || gameId;

  const productSnaps = await products().where('gameId', '==', gameId).get();

  const batchDb = typeof db?.batch === 'function' ? db : products().firestore;
  let batch = batchDb.batch();
  let pending = 0;

  for (const doc of productSnaps.docs) {
    batch.delete(doc.ref);
    pending++;
    if (pending >= 400) {
      await batch.commit();
      batch = batchDb.batch();
      pending = 0;
    }
  }

  batch.delete(games().doc(gameId));
  await batch.commit();

  invalidateCatalogCache();

  return {
    deleted: true,
    deletedProducts: productSnaps.size,
    gameName,
  };
}
