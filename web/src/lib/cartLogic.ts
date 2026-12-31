/**
 * Lógica pura del Carrito Global multicuenta.
 * Sin dependencias de React ni `window` para poder probarse con `node --test`.
 *
 * Identidad de línea: `(gameId, productId, normalizedPlayerId, normalizedServerId)`
 * (y `email:<correo>` cuando el ítem no usa `playerId` y sí `deliveryEmail`).
 * Identidad de cuenta visual: `(gameId, normalizedPlayerId, normalizedServerId)`
 * (mismo juego + mismo ID agrupa sus productos en una sola tarjeta; distinto ID
 * genera una tarjeta independiente dentro del mismo juego).
 */
function normalizeKeySegment(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

export const CART_MAX_LINES = 15;
export const CART_MAX_LINE_QTY = 10;

export interface CartAccountProfileLike {
  uid: string;
  nickname: string;
}

export interface CartGameAccountData {
  playerId: string;
  serverId: string;
  playerNickname: string;
  playerFields: Record<string, string>;
  verified: boolean;
  verifiedRegion: string | null;
  verifiedProfile: CartAccountProfileLike | null;
  deliveryEmail: string;
  targetEmail: string;
  contactPhone: string;
  manualData: Record<string, string>;
}

export interface CartItemData {
  lineId: string;
  gameId: string;
  gameName: string;
  gameSlug: string;
  gameImage: string;
  productId: string;
  productName: string;
  unitPriceUsd: number;
  quantity: number;
  maxQuantity: number;
  fulfillmentType: 'auto' | 'manual';
  manualFlow?: 'notify' | 'whatsapp' | 'phone' | null;
  providerFamily?: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia';
  requiresDeliveryEmail?: boolean;
  requiresPlayerData?: boolean;
  // Metadata de cuenta destino propia de esta línea
  playerId?: string;
  serverId?: string;
  playerNickname?: string;
  playerFields?: Record<string, string>;
  verified?: boolean;
  verifiedRegion?: string | null;
  verifiedProfile?: CartAccountProfileLike | null;
  deliveryEmail?: string;
  targetEmail?: string;
  contactPhone?: string;
  manualData?: Record<string, string>;
}

export interface CartAccountGroup<T extends CartItemData = CartItemData> {
  accountKey: string;
  gameId: string;
  gameName: string;
  gameSlug: string;
  gameImage: string;
  account: CartGameAccountData;
  items: T[];
  totalUnits: number;
}

export type AddCartLineResult<T extends CartItemData = CartItemData> =
  | { ok: true; merged: boolean; quantity: number; lineId: string; items: T[] }
  | { ok: false; reason: 'max_lines' | 'max_one' | 'max_quantity'; items: T[] };

export function createEmptyAccountData(): CartGameAccountData {
  return {
    playerId: '',
    serverId: '',
    playerNickname: '',
    playerFields: {},
    verified: false,
    verifiedRegion: null,
    verifiedProfile: null,
    deliveryEmail: '',
    targetEmail: '',
    contactPhone: '',
    manualData: {},
  };
}

function clampInt(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function safeStringRecord(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function normalizeEmail(value: string | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** Clave única de cuenta destino dentro de un juego. */
export function buildCartAccountKey(input: {
  gameId: string;
  playerId?: string | null;
  serverId?: string | null;
  deliveryEmail?: string | null;
}): string {
  const gameId = input.gameId.trim();
  const normPlayer = normalizeKeySegment(input.playerId);
  const normServer = normalizeKeySegment(input.serverId);
  if (normPlayer || normServer) {
    return `${gameId}::${normPlayer}::${normServer}`;
  }
  const normEmail = normalizeEmail(input.deliveryEmail ?? undefined);
  if (normEmail) {
    return `${gameId}::email:${normEmail}::`;
  }
  return `${gameId}::::`;
}

/** Clave única de línea del carrito: `(gameId, productId, playerId, serverId)`. */
export function buildCartLineKey(input: {
  gameId: string;
  productId: string;
  playerId?: string | null;
  serverId?: string | null;
  deliveryEmail?: string | null;
}): string {
  const gameId = input.gameId.trim();
  const productId = input.productId.trim();
  const normPlayer = normalizeKeySegment(input.playerId);
  const normServer = normalizeKeySegment(input.serverId);
  if (normPlayer || normServer) {
    return `${gameId}::${productId}::${normPlayer}::${normServer}`;
  }
  const normEmail = normalizeEmail(input.deliveryEmail ?? undefined);
  if (normEmail) {
    return `${gameId}::${productId}::email:${normEmail}::`;
  }
  return `${gameId}::${productId}::::`;
}

/** Extrae el objeto `CartGameAccountData` desde una línea del carrito. */
export function extractAccountFromItem(item: Partial<CartItemData>): CartGameAccountData {
  return {
    playerId: normalizeKeySegment(item.playerId),
    serverId: normalizeKeySegment(item.serverId),
    playerNickname: typeof item.playerNickname === 'string' ? item.playerNickname : '',
    playerFields: safeStringRecord(item.playerFields),
    verified: item.verified === true,
    verifiedRegion: typeof item.verifiedRegion === 'string' ? item.verifiedRegion : null,
    verifiedProfile:
      item.verifiedProfile &&
      typeof item.verifiedProfile === 'object' &&
      typeof item.verifiedProfile.uid === 'string' &&
      typeof item.verifiedProfile.nickname === 'string'
        ? item.verifiedProfile
        : null,
    deliveryEmail: typeof item.deliveryEmail === 'string' ? item.deliveryEmail : '',
    targetEmail: typeof item.targetEmail === 'string' ? item.targetEmail : '',
    contactPhone: typeof item.contactPhone === 'string' ? item.contactPhone : '',
    manualData: safeStringRecord(item.manualData),
  };
}

/** Fusiona un parche parcial sobre una cuenta existente preservando/limpiando verificación. */
export function mergeAccountData(
  prev: CartGameAccountData | undefined,
  patch: Partial<CartGameAccountData> | undefined
): CartGameAccountData {
  const base = prev ?? createEmptyAccountData();
  if (!patch) return base;

  const nextPlayerId =
    patch.playerId !== undefined ? normalizeKeySegment(patch.playerId) : base.playerId;
  const nextServerId =
    patch.serverId !== undefined ? normalizeKeySegment(patch.serverId) : base.serverId;
  const playerIdChanged = patch.playerId !== undefined && nextPlayerId !== base.playerId;
  const serverIdChanged = patch.serverId !== undefined && nextServerId !== base.serverId;
  const shouldClearVerification =
    (playerIdChanged || serverIdChanged) &&
    patch.verified !== true &&
    patch.verifiedProfile === undefined;

  return {
    ...base,
    ...patch,
    playerId: nextPlayerId,
    serverId: nextServerId,
    ...(shouldClearVerification
      ? {
          verified: false,
          verifiedRegion: null,
          verifiedProfile: null,
          playerNickname: '',
        }
      : {}),
    playerFields: patch.playerFields
      ? { ...base.playerFields, ...patch.playerFields }
      : base.playerFields,
    manualData: patch.manualData
      ? { ...base.manualData, ...patch.manualData }
      : base.manualData,
  };
}

/** Aplica una cuenta a una línea del carrito y recalcula `lineId`. */
export function applyAccountToItem<T extends CartItemData>(
  item: T,
  account: CartGameAccountData
): T {
  const lineId = buildCartLineKey({
    gameId: item.gameId,
    productId: item.productId,
    playerId: account.playerId,
    serverId: account.serverId,
    deliveryEmail: account.deliveryEmail,
  });
  return {
    ...item,
    lineId,
    playerId: account.playerId,
    serverId: account.serverId,
    playerNickname: account.playerNickname,
    playerFields: { ...account.playerFields },
    verified: account.verified,
    verifiedRegion: account.verifiedRegion,
    verifiedProfile: account.verifiedProfile,
    deliveryEmail: account.deliveryEmail,
    targetEmail: account.targetEmail,
    contactPhone: account.contactPhone,
    manualData: { ...account.manualData },
  };
}

/**
 * Construye `accountsByGame` de respaldo para retrocompatibilidad con
 * lectores/clientes antiguos que sólo consultan la primera cuenta por juego.
 */
export function deriveLegacyAccountsByGame<T extends CartItemData>(
  items: T[]
): Record<string, CartGameAccountData> {
  const out: Record<string, CartGameAccountData> = {};
  for (const item of items) {
    if (!out[item.gameId]) {
      out[item.gameId] = extractAccountFromItem(item);
    }
  }
  return out;
}

/**
 * Migra carritos legados (sin `lineId` ni cuenta por ítem) hidratando cada
 * ítem desde `accountsByGame[item.gameId]` sin perder datos ni lanzar errores.
 */
export function hydrateLegacyCartItems<T extends CartItemData>(
  rawItems: Array<Omit<T, 'lineId'> & { lineId?: string }>,
  legacyAccountsByGame?: Record<string, Partial<CartGameAccountData>>
): T[] {
  const result: T[] = [];
  const indexByLineId = new Map<string, number>();

  for (const raw of rawItems) {
    const legacyAcc = legacyAccountsByGame?.[raw.gameId];
    const hasOwnAccountData = Boolean(
      (typeof raw.playerId === 'string' && raw.playerId.trim()) ||
        (typeof raw.serverId === 'string' && raw.serverId.trim()) ||
        (typeof raw.deliveryEmail === 'string' && raw.deliveryEmail.trim()) ||
        raw.verified === true ||
        (raw.playerFields && Object.keys(raw.playerFields).length > 0)
    );
    const mergedAccount = hasOwnAccountData
      ? extractAccountFromItem(raw)
      : mergeAccountData(createEmptyAccountData(), legacyAcc);
    const maxQ = clampInt(raw.maxQuantity, 1, CART_MAX_LINE_QTY);
    const qty = clampInt(raw.quantity, 1, maxQ);
    const hydrated = applyAccountToItem(
      {
        ...raw,
        gameImage: typeof raw.gameImage === 'string' ? raw.gameImage : '',
        maxQuantity: maxQ,
        quantity: qty,
        lineId: '',
      } as T,
      mergedAccount
    );

    const existingIdx = indexByLineId.get(hydrated.lineId);
    if (existingIdx !== undefined) {
      const existing = result[existingIdx];
      const mergedMax = Math.min(existing.maxQuantity, hydrated.maxQuantity);
      result[existingIdx] = {
        ...existing,
        maxQuantity: mergedMax,
        quantity: clampInt(existing.quantity + hydrated.quantity, 1, mergedMax),
      };
    } else if (result.length < CART_MAX_LINES) {
      indexByLineId.set(hydrated.lineId, result.length);
      result.push(hydrated);
    }
  }

  return result;
}

/**
 * Agrega un producto al carrito respetando identidad multicuenta:
 * - Mismo `(gameId, productId, playerId, serverId)` → incrementa cantidad.
 * - Distinto `playerId` o `serverId` → crea una nueva línea independiente
 *   sin tocar ni sobrescribir las líneas existentes.
 */
export function addCartLine<T extends CartItemData>(
  items: T[],
  incoming: Omit<T, 'quantity' | 'lineId'> & { quantity?: number; lineId?: string },
  accountPatch?: Partial<CartGameAccountData>
): AddCartLineResult<T> {
  const maxQuantity = clampInt(incoming.maxQuantity, 1, CART_MAX_LINE_QTY);
  const requestedQty = clampInt(incoming.quantity ?? 1, 1, maxQuantity);
  const incomingAccount = mergeAccountData(extractAccountFromItem(incoming), accountPatch);
  const lineId = buildCartLineKey({
    gameId: incoming.gameId,
    productId: incoming.productId,
    playerId: incomingAccount.playerId,
    serverId: incomingAccount.serverId,
    deliveryEmail: incomingAccount.deliveryEmail,
  });

  const existingIdx = items.findIndex((i) => i.lineId === lineId);
  if (existingIdx >= 0) {
    const existing = items[existingIdx];
    const mergedAccount = mergeAccountData(extractAccountFromItem(existing), incomingAccount);
    if (maxQuantity === 1) {
      return { ok: false, reason: 'max_one', items };
    }
    if (existing.quantity >= maxQuantity) {
      return { ok: false, reason: 'max_quantity', items };
    }
    const nextQty = Math.min(maxQuantity, existing.quantity + requestedQty);
    const nextItems = items.map((item, idx) =>
      idx === existingIdx
        ? applyAccountToItem(
            {
              ...item,
              unitPriceUsd: incoming.unitPriceUsd,
              maxQuantity,
              quantity: nextQty,
            },
            mergedAccount
          )
        : item
    );
    return { ok: true, merged: true, quantity: nextQty, lineId, items: nextItems };
  }

  if (items.length >= CART_MAX_LINES) {
    return { ok: false, reason: 'max_lines', items };
  }

  const nextItem = applyAccountToItem(
    {
      ...incoming,
      maxQuantity,
      quantity: requestedQty,
      lineId,
    } as T,
    incomingAccount
  );
  return {
    ok: true,
    merged: false,
    quantity: requestedQty,
    lineId,
    items: [...items, nextItem],
  };
}

/** Actualiza cantidad de una línea concreta (por `lineId`). */
export function updateCartLineQty<T extends CartItemData>(
  items: T[],
  lineId: string,
  quantity: number
): T[] {
  return items.map((item) =>
    item.lineId === lineId
      ? { ...item, quantity: clampInt(quantity, 1, item.maxQuantity) }
      : item
  );
}

/** Elimina una línea concreta (por `lineId`). */
export function removeCartLine<T extends CartItemData>(items: T[], lineId: string): T[] {
  return items.filter((item) => item.lineId !== lineId);
}

/**
 * Actualiza únicamente la cuenta de las líneas pertenecientes a `targetAccountKey`.
 * Si el nuevo `(playerId, serverId)` coincide con otra cuenta ya existente del mismo
 * juego, fusiona limpiamente las líneas del mismo producto sumando cantidades.
 */
export function updateCartAccountGroup<T extends CartItemData>(
  items: T[],
  targetAccountKey: string,
  patch: Partial<CartGameAccountData>
): { items: T[]; nextAccountKey: string; merged: boolean; clampedProducts: string[] } {
  const targetItems = items.filter(
    (item) =>
      buildCartAccountKey({
        gameId: item.gameId,
        playerId: item.playerId,
        serverId: item.serverId,
        deliveryEmail: item.deliveryEmail,
      }) === targetAccountKey
  );
  if (targetItems.length === 0) {
    return { items, nextAccountKey: targetAccountKey, merged: false, clampedProducts: [] };
  }

  const nextAccount = mergeAccountData(extractAccountFromItem(targetItems[0]), patch);
  const nextAccountKey = buildCartAccountKey({
    gameId: targetItems[0].gameId,
    playerId: nextAccount.playerId,
    serverId: nextAccount.serverId,
    deliveryEmail: nextAccount.deliveryEmail,
  });

  const result: T[] = [];
  const idxByLineId = new Map<string, number>();
  let merged = false;
  const clampedProducts: string[] = [];

  for (const item of items) {
    const itemAccKey = buildCartAccountKey({
      gameId: item.gameId,
      playerId: item.playerId,
      serverId: item.serverId,
      deliveryEmail: item.deliveryEmail,
    });
    const nextItem =
      itemAccKey === targetAccountKey
        ? applyAccountToItem(item, nextAccount)
        : item;

    const existingIdx = idxByLineId.get(nextItem.lineId);
    if (existingIdx !== undefined) {
      merged = true;
      const existing = result[existingIdx];
      const maxQ = Math.min(existing.maxQuantity, nextItem.maxQuantity);
      const rawSum = existing.quantity + nextItem.quantity;
      if (rawSum > maxQ) clampedProducts.push(existing.productName);
      // Conserva verificación/perfil más completo al fusionar dos bloques.
      const keepNextAcc =
        Boolean(nextItem.verified && !existing.verified) ||
        Boolean(nextItem.verifiedProfile && !existing.verifiedProfile);
      const winnerAcc = keepNextAcc
        ? extractAccountFromItem(nextItem)
        : extractAccountFromItem(existing);
      result[existingIdx] = applyAccountToItem(
        {
          ...existing,
          unitPriceUsd: nextItem.unitPriceUsd,
          maxQuantity: maxQ,
          quantity: clampInt(rawSum, 1, maxQ),
        },
        winnerAcc
      );
    } else {
      idxByLineId.set(nextItem.lineId, result.length);
      result.push(nextItem);
    }
  }

  return { items: result, nextAccountKey, merged, clampedProducts };
}

/**
 * Agrupa las líneas del carrito por `(gameId, normalizedPlayerId, normalizedServerId)`.
 * Dos productos distintos para el mismo ID comparten tarjeta; el mismo (o distinto)
 * producto para dos IDs diferentes producen 2 tarjetas independientes.
 */
export function groupCartItemsByAccount<T extends CartItemData>(
  items: T[]
): Array<CartAccountGroup<T>> {
  const map = new Map<string, CartAccountGroup<T>>();
  for (const item of items) {
    const accountKey = buildCartAccountKey({
      gameId: item.gameId,
      playerId: item.playerId,
      serverId: item.serverId,
      deliveryEmail: item.deliveryEmail,
    });
    const existing = map.get(accountKey);
    if (existing) {
      existing.items.push(item);
      existing.totalUnits += item.quantity;
      if (!existing.account.verified && item.verified) {
        existing.account = extractAccountFromItem(item);
      } else if (!existing.account.verifiedProfile && item.verifiedProfile) {
        existing.account = {
          ...existing.account,
          verifiedProfile: item.verifiedProfile,
          playerNickname: existing.account.playerNickname || item.playerNickname || '',
          verifiedRegion: existing.account.verifiedRegion ?? item.verifiedRegion ?? null,
        };
      }
    } else {
      map.set(accountKey, {
        accountKey,
        gameId: item.gameId,
        gameName: item.gameName,
        gameSlug: item.gameSlug,
        gameImage: item.gameImage,
        account: extractAccountFromItem(item),
        items: [item],
        totalUnits: item.quantity,
      });
    }
  }
  return [...map.values()];
}

/** Fusiona líneas locales y remotas respetando la identidad por `lineId`. */
export function mergeCartLinesForSync<T extends CartItemData>(
  localItems: T[],
  remoteItems: T[],
  preferLocal = true
): T[] {
  const map = new Map<string, T>();
  const baseList = preferLocal ? remoteItems : localItems;
  const preferredList = preferLocal ? localItems : remoteItems;
  const ordered = [
    ...baseList.map((item) => ({ item, isPreferred: false })),
    ...preferredList.map((item) => ({ item, isPreferred: true })),
  ];

  for (const { item, isPreferred } of ordered) {
    const existing = map.get(item.lineId);
    if (existing) {
      const maxQ = clampInt(Math.min(existing.maxQuantity, item.maxQuantity), 1, CART_MAX_LINE_QTY);
      const preferredAcc = isPreferred
        ? extractAccountFromItem(item)
        : extractAccountFromItem(existing);
      const fallbackAcc = isPreferred
        ? extractAccountFromItem(existing)
        : extractAccountFromItem(item);
      const mergedAcc: CartGameAccountData = {
        ...fallbackAcc,
        ...preferredAcc,
        playerNickname: preferredAcc.playerNickname || fallbackAcc.playerNickname,
        verified: preferredAcc.verified || fallbackAcc.verified,
        verifiedRegion: preferredAcc.verifiedRegion ?? fallbackAcc.verifiedRegion,
        verifiedProfile: preferredAcc.verifiedProfile ?? fallbackAcc.verifiedProfile,
        deliveryEmail: preferredAcc.deliveryEmail || fallbackAcc.deliveryEmail,
        targetEmail: preferredAcc.targetEmail || fallbackAcc.targetEmail,
        contactPhone: preferredAcc.contactPhone || fallbackAcc.contactPhone,
        playerFields: { ...fallbackAcc.playerFields, ...preferredAcc.playerFields },
        manualData: { ...fallbackAcc.manualData, ...preferredAcc.manualData },
      };
      map.set(
        item.lineId,
        applyAccountToItem(
          {
            ...existing,
            unitPriceUsd: item.unitPriceUsd,
            maxQuantity: maxQ,
            quantity: clampInt(existing.quantity + item.quantity, 1, maxQ),
          },
          mergedAcc
        )
      );
    } else if (map.size < CART_MAX_LINES) {
      map.set(item.lineId, item);
    }
  }
  return [...map.values()].slice(0, CART_MAX_LINES);
}
