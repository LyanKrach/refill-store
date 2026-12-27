/**
 * Estado global del Carrito Global:
 * - Persiste en `localStorage` (`refill_global_cart_v1`) con TTL estricto de 24 h.
 * - Sincroniza en la nube (`/api/cart`) para usuarios autenticados entre PC y móvil.
 * - Al cerrar sesión limpia los datos pertenecientes a ese usuario.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/providers/AuthProvider';
import type { ManualFlow } from '@/types/models';
import type { EnrichedFreeFireProfile } from '@/components/PlayerProfileCard';

export const CART_STORAGE_KEY = 'refill_global_cart_v1';
export const CART_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CART_LINES = 15;
export const MAX_CART_LINE_QTY = 10;

const SYNC_DEBOUNCE_MS = 600;
const PULL_COOLDOWN_MS = 15_000;
const EXPIRY_CHECK_INTERVAL_MS = 60_000;

export interface CartItem {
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
  manualFlow?: ManualFlow | null;
  providerFamily?: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia';
  requiresDeliveryEmail?: boolean;
  requiresPlayerData?: boolean;
}

export interface CartGameAccount {
  playerId: string;
  serverId: string;
  playerNickname: string;
  playerFields: Record<string, string>;
  verified: boolean;
  verifiedRegion: string | null;
  verifiedProfile: EnrichedFreeFireProfile | null;
  deliveryEmail: string;
  targetEmail: string;
  contactPhone: string;
  manualData: Record<string, string>;
}

export function createEmptyGameAccount(): CartGameAccount {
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

interface CartState {
  items: CartItem[];
  accountsByGame: Record<string, CartGameAccount>;
  createdAt: number | null;
  updatedAt: number | null;
  expiresAt: number | null;
  ownerUid: string | null;
}

interface PersistedCart extends CartState {
  version: 1;
}

interface RemoteCartPayload {
  items: CartItem[];
  accountsByGame: Record<string, Partial<CartGameAccount>>;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

interface RemoteCartResponse {
  cart: RemoteCartPayload | null;
  expired?: boolean;
}

export type AddCartItemResult =
  | { ok: true; merged: boolean; quantity: number }
  | { ok: false; reason: 'max_lines' | 'max_one' | 'max_quantity' };

interface CartContextValue {
  items: CartItem[];
  accountsByGame: Record<string, CartGameAccount>;
  totalUnits: number;
  subtotalUsd: number;
  hasAuto: boolean;
  hasManual: boolean;
  isMixed: boolean;
  expiresAt: number | null;
  isDrawerOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
  addItem: (
    item: Omit<CartItem, 'quantity'> & { quantity?: number },
    accountPatch?: Partial<CartGameAccount>
  ) => AddCartItemResult;
  updateQuantity: (productId: string, quantity: number) => void;
  removeItem: (productId: string) => void;
  setGameAccount: (gameId: string, patch: Partial<CartGameAccount>) => void;
  clearCart: () => void;
}

const CartContext = createContext<CartContextValue | undefined>(undefined);

function emptyCartState(): CartState {
  return {
    items: [],
    accountsByGame: {},
    createdAt: null,
    updatedAt: null,
    expiresAt: null,
    ownerUid: null,
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function isExpired(expiresAt: number | null, nowMs = Date.now()): boolean {
  return expiresAt !== null && Number.isFinite(expiresAt) && nowMs >= expiresAt;
}

function isValidCartItem(value: unknown): value is CartItem {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<CartItem>;
  return (
    typeof v.gameId === 'string' &&
    v.gameId.length > 0 &&
    typeof v.gameName === 'string' &&
    typeof v.gameSlug === 'string' &&
    typeof v.productId === 'string' &&
    v.productId.length > 0 &&
    typeof v.productName === 'string' &&
    typeof v.unitPriceUsd === 'number' &&
    Number.isFinite(v.unitPriceUsd) &&
    v.unitPriceUsd >= 0 &&
    typeof v.quantity === 'number' &&
    Number.isFinite(v.quantity) &&
    v.quantity >= 1 &&
    typeof v.maxQuantity === 'number' &&
    Number.isFinite(v.maxQuantity) &&
    v.maxQuantity >= 1 &&
    (v.fulfillmentType === 'auto' || v.fulfillmentType === 'manual')
  );
}

function sanitizeAccount(raw: unknown): CartGameAccount {
  const empty = createEmptyGameAccount();
  if (!raw || typeof raw !== 'object') return empty;
  const obj = raw as Record<string, unknown>;
  const safeRecord = (input: unknown): Record<string, string> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  };
  const rawProfile = obj.verifiedProfile;
  const safeProfile =
    rawProfile &&
    typeof rawProfile === 'object' &&
    !Array.isArray(rawProfile) &&
    typeof (rawProfile as Record<string, unknown>).uid === 'string' &&
    typeof (rawProfile as Record<string, unknown>).nickname === 'string'
      ? (rawProfile as EnrichedFreeFireProfile)
      : null;
  return {
    playerId: typeof obj.playerId === 'string' ? obj.playerId : '',
    serverId: typeof obj.serverId === 'string' ? obj.serverId : '',
    playerNickname: typeof obj.playerNickname === 'string' ? obj.playerNickname : '',
    playerFields: safeRecord(obj.playerFields),
    verified: obj.verified === true,
    verifiedRegion: typeof obj.verifiedRegion === 'string' ? obj.verifiedRegion : null,
    verifiedProfile: safeProfile,
    deliveryEmail: typeof obj.deliveryEmail === 'string' ? obj.deliveryEmail : '',
    targetEmail: typeof obj.targetEmail === 'string' ? obj.targetEmail : '',
    contactPhone: typeof obj.contactPhone === 'string' ? obj.contactPhone : '',
    manualData: safeRecord(obj.manualData),
  };
}

function sanitizeItems(rawItems: unknown[]): CartItem[] {
  return rawItems
    .filter(isValidCartItem)
    .slice(0, MAX_CART_LINES)
    .map((item) => {
      const maxQ = clamp(item.maxQuantity, 1, MAX_CART_LINE_QTY);
      return {
        ...item,
        gameImage: typeof item.gameImage === 'string' ? item.gameImage : '',
        maxQuantity: maxQ,
        quantity: clamp(item.quantity, 1, maxQ),
      };
    });
}

function sanitizeAccountsMap(
  rawMap: unknown,
  items: CartItem[]
): Record<string, CartGameAccount> {
  const activeGames = new Set(items.map((item) => item.gameId));
  const out: Record<string, CartGameAccount> = {};
  if (rawMap && typeof rawMap === 'object') {
    for (const [gid, acc] of Object.entries(rawMap as Record<string, unknown>)) {
      if (activeGames.has(gid)) out[gid] = sanitizeAccount(acc);
    }
  }
  return out;
}

function clearLocalStorageCart() {
  try {
    window.localStorage.removeItem(CART_STORAGE_KEY);
  } catch {
    // Ignorar errores de acceso a localStorage.
  }
}

function loadInitialCart(): CartState {
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return emptyCartState();
    const parsed = JSON.parse(raw) as Partial<PersistedCart>;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.items)) {
      clearLocalStorageCart();
      return emptyCartState();
    }
    const items = sanitizeItems(parsed.items);
    if (items.length === 0) {
      clearLocalStorageCart();
      return emptyCartState();
    }
    const nowMs = Date.now();
    const createdAt =
      typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)
        ? parsed.createdAt
        : nowMs;
    const expiresAt =
      typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)
        ? parsed.expiresAt
        : createdAt + CART_TTL_MS;
    if (isExpired(expiresAt, nowMs)) {
      clearLocalStorageCart();
      return emptyCartState();
    }
    const updatedAt =
      typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : createdAt;
    const ownerUid = typeof parsed.ownerUid === 'string' && parsed.ownerUid ? parsed.ownerUid : null;
    return {
      items,
      accountsByGame: sanitizeAccountsMap(parsed.accountsByGame, items),
      createdAt,
      updatedAt,
      expiresAt,
      ownerUid,
    };
  } catch {
    clearLocalStorageCart();
    return emptyCartState();
  }
}

function mergeCartItems(localItems: CartItem[], remoteItems: CartItem[]): CartItem[] {
  const map = new Map<string, CartItem>();
  for (const item of remoteItems) {
    map.set(item.productId, item);
  }
  for (const item of localItems) {
    const existing = map.get(item.productId);
    if (existing) {
      const maxQ = clamp(Math.min(existing.maxQuantity, item.maxQuantity), 1, MAX_CART_LINE_QTY);
      map.set(item.productId, {
        ...existing,
        unitPriceUsd: item.unitPriceUsd,
        maxQuantity: maxQ,
        quantity: clamp(existing.quantity + item.quantity, 1, maxQ),
      });
    } else if (map.size < MAX_CART_LINES) {
      map.set(item.productId, item);
    }
  }
  return [...map.values()].slice(0, MAX_CART_LINES);
}

function mergeAccountsForSync(
  older: Record<string, CartGameAccount>,
  newer: Record<string, CartGameAccount>,
  items: CartItem[]
): Record<string, CartGameAccount> {
  const activeGames = new Set(items.map((i) => i.gameId));
  const out: Record<string, CartGameAccount> = {};
  for (const gid of activeGames) {
    const a = older[gid];
    const b = newer[gid];
    if (!a && !b) continue;
    if (!a) {
      out[gid] = b;
      continue;
    }
    if (!b) {
      out[gid] = a;
      continue;
    }
    const useNewerAccount = Boolean(b.playerId.trim() || b.deliveryEmail.trim() || b.contactPhone.trim());
    out[gid] = useNewerAccount
      ? {
          ...a,
          ...b,
          playerId: b.playerId || a.playerId,
          serverId: b.serverId || a.serverId,
          playerNickname: b.playerId ? b.playerNickname : a.playerNickname,
          verified: b.playerId ? b.verified : a.verified,
          verifiedRegion: b.playerId ? b.verifiedRegion : a.verifiedRegion,
          verifiedProfile: b.playerId ? b.verifiedProfile : a.verifiedProfile,
          deliveryEmail: b.deliveryEmail || a.deliveryEmail,
          targetEmail: b.targetEmail || a.targetEmail,
          contactPhone: b.contactPhone || a.contactPhone,
          playerFields: { ...a.playerFields, ...b.playerFields },
          manualData: { ...a.manualData, ...b.manualData },
        }
      : a;
  }
  return out;
}

function mergeAccount(
  prev: CartGameAccount | undefined,
  patch: Partial<CartGameAccount> | undefined
): CartGameAccount {
  const base = prev ?? createEmptyGameAccount();
  if (!patch) return base;
  const playerIdChanged =
    patch.playerId !== undefined && patch.playerId !== base.playerId;
  const serverIdChanged =
    patch.serverId !== undefined && patch.serverId !== base.serverId;
  const shouldClearVerification =
    (playerIdChanged || serverIdChanged) &&
    patch.verified !== true &&
    patch.verifiedProfile === undefined;
  return {
    ...base,
    ...patch,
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

export function CartProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const currentUid = user?.uid ?? null;

  const [state, setState] = useState<CartState>(() => loadInitialCart());
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  const stateRef = useRef<CartState>(state);
  stateRef.current = state;

  const prevUidRef = useRef<string | null>(currentUid);
  const pushTimerRef = useRef<number | null>(null);
  const pendingPushRef = useRef(false);
  const lastPullAtRef = useRef(0);
  const pullSeqRef = useRef(0);

  const cancelPendingPush = useCallback(() => {
    if (pushTimerRef.current !== null) {
      window.clearTimeout(pushTimerRef.current);
      pushTimerRef.current = null;
    }
    pendingPushRef.current = false;
  }, []);

  const persistToCloud = useCallback((next: CartState, uid: string) => {
    if (next.items.length === 0) {
      void api.delete('/cart').catch(() => undefined);
      return;
    }
    void api
      .put<RemoteCartResponse>('/cart', {
        items: next.items,
        accountsByGame: next.accountsByGame,
      })
      .then((res) => {
        if (!res?.cart) return;
        setState((prev) => {
          if (prev.ownerUid !== uid || prev.items.length === 0) return prev;
          // Sincroniza timestamps autoritativos del servidor (ventana fija 24h)
          // sin pisar ediciones locales más recientes.
          const serverCreated = res.cart!.createdAt;
          const serverExpires = res.cart!.expiresAt;
          if (prev.createdAt === serverCreated && prev.expiresAt === serverExpires) {
            return prev;
          }
          return {
            ...prev,
            createdAt: serverCreated,
            expiresAt: serverExpires,
          };
        });
      })
      .catch(() => undefined);
  }, []);

  const scheduleCloudPush = useCallback(
    (next: CartState) => {
      if (!currentUid) return;
      pendingPushRef.current = true;
      if (pushTimerRef.current !== null) {
        window.clearTimeout(pushTimerRef.current);
      }
      const snapshot: CartState = { ...next, ownerUid: currentUid };
      pushTimerRef.current = window.setTimeout(() => {
        pushTimerRef.current = null;
        pendingPushRef.current = false;
        persistToCloud(snapshot, currentUid);
      }, SYNC_DEBOUNCE_MS);
    },
    [currentUid, persistToCloud]
  );

  // Persistencia inmediata en localStorage (o limpieza al vaciarse/expirar).
  useEffect(() => {
    if (state.items.length === 0) {
      clearLocalStorageCart();
      return;
    }
    try {
      const payload: PersistedCart = {
        version: 1,
        ...state,
      };
      window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignorar errores de cuota / modo incógnito.
    }
  }, [state]);

  // Expiración automática 24h en cliente (intervalo 60s + focus/visibilitychange).
  const checkLocalExpiry = useCallback(() => {
    const current = stateRef.current;
    if (current.items.length === 0) return false;
    if (isExpired(current.expiresAt)) {
      cancelPendingPush();
      clearLocalStorageCart();
      setState(emptyCartState());
      return true;
    }
    return false;
  }, [cancelPendingPush]);

  useEffect(() => {
    if (state.items.length === 0) return undefined;
    const timer = window.setInterval(() => {
      checkLocalExpiry();
    }, EXPIRY_CHECK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [state.items.length, checkLocalExpiry]);

  // Pull desde `/api/cart` para sincronizar cambios de otros dispositivos.
  const pullRemoteCart = useCallback(
    async (uid: string, force = false) => {
      const nowMs = Date.now();
      if (!force && nowMs - lastPullAtRef.current < PULL_COOLDOWN_MS) return;
      lastPullAtRef.current = nowMs;
      const seq = ++pullSeqRef.current;

      try {
        const res = await api.get<RemoteCartResponse>('/cart');
        if (seq !== pullSeqRef.current || prevUidRef.current !== uid) return;

        const local = stateRef.current;
        const localValid = local.items.length > 0 && !isExpired(local.expiresAt);
        const remote = res?.cart ?? null;
        const remoteValid = Boolean(
          remote && Array.isArray(remote.items) && remote.items.length > 0 && !isExpired(remote.expiresAt)
        );

        // Si el usuario tiene una escritura local en cola, no la pisamos con un GET viejo.
        if (pendingPushRef.current && localValid) return;

        if (!remoteValid) {
          if (localValid && local.ownerUid === uid) {
            // Se vació/pagó en otro dispositivo o venció en la nube.
            clearLocalStorageCart();
            setState(emptyCartState());
          } else if (localValid && !local.ownerUid) {
            // Carrito de invitado previo al login: subirlo a la nube.
            const owned: CartState = { ...local, ownerUid: uid };
            setState(owned);
            persistToCloud(owned, uid);
          } else if (!localValid && local.items.length > 0) {
            clearLocalStorageCart();
            setState(emptyCartState());
          }
          return;
        }

        const remoteItems = sanitizeItems(remote!.items);
        const remoteAccounts = sanitizeAccountsMap(remote!.accountsByGame, remoteItems);
        const remoteState: CartState = {
          items: remoteItems,
          accountsByGame: remoteAccounts,
          createdAt: remote!.createdAt,
          updatedAt: remote!.updatedAt,
          expiresAt: remote!.expiresAt,
          ownerUid: uid,
        };

        if (!localValid || (local.ownerUid && local.ownerUid !== uid)) {
          setState(remoteState);
          return;
        }

        if (!local.ownerUid) {
          // Mezcla carrito de invitado local + carrito existente en la nube.
          const mergedItems = mergeCartItems(local.items, remoteItems);
          const localIsNewer = (local.updatedAt ?? 0) >= remote!.updatedAt;
          const mergedAccounts = localIsNewer
            ? mergeAccountsForSync(remoteAccounts, local.accountsByGame, mergedItems)
            : mergeAccountsForSync(local.accountsByGame, remoteAccounts, mergedItems);
          const createdAt = Math.min(local.createdAt ?? Date.now(), remote!.createdAt);
          const expiresAt = Math.min(
            local.expiresAt ?? Date.now() + CART_TTL_MS,
            remote!.expiresAt
          );
          const merged: CartState = {
            items: mergedItems,
            accountsByGame: mergedAccounts,
            createdAt,
            updatedAt: Date.now(),
            expiresAt,
            ownerUid: uid,
          };
          setState(merged);
          persistToCloud(merged, uid);
          return;
        }

        // Mismo ownerUid: gana el estado con `updatedAt` más reciente.
        if (remoteState.updatedAt! >= (local.updatedAt ?? 0)) {
          setState(remoteState);
        } else {
          persistToCloud(local, uid);
        }
      } catch {
        // Sin red o error transitorio: mantenemos el estado local.
      }
    },
    [persistToCloud]
  );

  // Detectar login, cambio de cuenta y logout.
  useEffect(() => {
    const prevUid = prevUidRef.current;
    prevUidRef.current = currentUid;

    if (prevUid && !currentUid) {
      // Logout: limpia carrito perteneciente al usuario anterior.
      cancelPendingPush();
      lastPullAtRef.current = 0;
      if (stateRef.current.ownerUid === prevUid) {
        clearLocalStorageCart();
        setState(emptyCartState());
      }
      return;
    }

    if (currentUid && currentUid !== prevUid) {
      cancelPendingPush();
      void pullRemoteCart(currentUid, true);
    } else if (currentUid && lastPullAtRef.current === 0) {
      // Montaje inicial con sesión ya activa.
      void pullRemoteCart(currentUid, true);
    }
  }, [currentUid, cancelPendingPush, pullRemoteCart]);

  // Refrescar expiración y sync al volver a enfocar la pestaña / app.
  useEffect(() => {
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return;
      checkLocalExpiry();
      if (prevUidRef.current) {
        void pullRemoteCart(prevUidRef.current, false);
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [checkLocalExpiry, pullRemoteCart]);

  useEffect(() => () => cancelPendingPush(), [cancelPendingPush]);

  const openDrawer = useCallback(() => setIsDrawerOpen(true), []);
  const closeDrawer = useCallback(() => setIsDrawerOpen(false), []);

  const addItem = useCallback(
    (
      incoming: Omit<CartItem, 'quantity'> & { quantity?: number },
      accountPatch?: Partial<CartGameAccount>
    ): AddCartItemResult => {
      const maxQuantity = clamp(incoming.maxQuantity, 1, MAX_CART_LINE_QTY);
      const requestedQty = clamp(incoming.quantity ?? 1, 1, maxQuantity);
      let result: AddCartItemResult = { ok: true, merged: false, quantity: requestedQty };
      let nextToSync: CartState | null = null;

      setState((prev) => {
        const nowMs = Date.now();
        const basePrev =
          prev.items.length > 0 && isExpired(prev.expiresAt, nowMs) ? emptyCartState() : prev;
        const wasEmpty = basePrev.items.length === 0;
        const existingIndex = basePrev.items.findIndex((i) => i.productId === incoming.productId);
        const nextAccounts = {
          ...basePrev.accountsByGame,
          [incoming.gameId]: mergeAccount(basePrev.accountsByGame[incoming.gameId], accountPatch),
        };
        const createdAt = wasEmpty ? nowMs : (basePrev.createdAt ?? nowMs);
        const expiresAt = wasEmpty ? nowMs + CART_TTL_MS : (basePrev.expiresAt ?? createdAt + CART_TTL_MS);

        if (existingIndex >= 0) {
          const existing = basePrev.items[existingIndex];
          if (maxQuantity === 1) {
            result = { ok: false, reason: 'max_one' };
            const updated: CartState = {
              ...basePrev,
              accountsByGame: nextAccounts,
              updatedAt: nowMs,
              ownerUid: currentUid ?? basePrev.ownerUid,
            };
            nextToSync = updated;
            return updated;
          }
          if (existing.quantity >= maxQuantity) {
            result = { ok: false, reason: 'max_quantity' };
            const updated: CartState = {
              ...basePrev,
              accountsByGame: nextAccounts,
              updatedAt: nowMs,
              ownerUid: currentUid ?? basePrev.ownerUid,
            };
            nextToSync = updated;
            return updated;
          }
          const nextQty = Math.min(maxQuantity, existing.quantity + requestedQty);
          const nextItems = basePrev.items.map((item, idx) =>
            idx === existingIndex
              ? {
                  ...item,
                  unitPriceUsd: incoming.unitPriceUsd,
                  maxQuantity,
                  quantity: nextQty,
                }
              : item
          );
          result = { ok: true, merged: true, quantity: nextQty };
          const updated: CartState = {
            items: nextItems,
            accountsByGame: nextAccounts,
            createdAt,
            updatedAt: nowMs,
            expiresAt,
            ownerUid: currentUid ?? basePrev.ownerUid,
          };
          nextToSync = updated;
          return updated;
        }

        if (basePrev.items.length >= MAX_CART_LINES) {
          result = { ok: false, reason: 'max_lines' };
          return basePrev;
        }

        const nextItem: CartItem = {
          ...incoming,
          maxQuantity,
          quantity: requestedQty,
        };
        result = { ok: true, merged: false, quantity: requestedQty };
        const updated: CartState = {
          items: [...basePrev.items, nextItem],
          accountsByGame: nextAccounts,
          createdAt,
          updatedAt: nowMs,
          expiresAt,
          ownerUid: currentUid ?? basePrev.ownerUid,
        };
        nextToSync = updated;
        return updated;
      });

      if (nextToSync && currentUid) scheduleCloudPush(nextToSync);
      return result;
    },
    [currentUid, scheduleCloudPush]
  );

  const updateQuantity = useCallback(
    (productId: string, quantity: number) => {
      let nextToSync: CartState | null = null;
      setState((prev) => {
        if (prev.items.length === 0) return prev;
        const nowMs = Date.now();
        if (isExpired(prev.expiresAt, nowMs)) return emptyCartState();
        const nextItems = prev.items.map((item) =>
          item.productId === productId
            ? { ...item, quantity: clamp(quantity, 1, item.maxQuantity) }
            : item
        );
        const updated: CartState = {
          ...prev,
          items: nextItems,
          updatedAt: nowMs,
          ownerUid: currentUid ?? prev.ownerUid,
        };
        nextToSync = updated;
        return updated;
      });
      if (nextToSync && currentUid) scheduleCloudPush(nextToSync);
    },
    [currentUid, scheduleCloudPush]
  );

  const removeItem = useCallback(
    (productId: string) => {
      let nextToSync: CartState | null = null;
      let becameEmpty = false;
      setState((prev) => {
        const target = prev.items.find((item) => item.productId === productId);
        const nextItems = prev.items.filter((item) => item.productId !== productId);
        if (nextItems.length === 0) {
          becameEmpty = true;
          return emptyCartState();
        }
        const nowMs = Date.now();
        let nextAccounts = prev.accountsByGame;
        if (target && !nextItems.some((item) => item.gameId === target.gameId)) {
          nextAccounts = { ...prev.accountsByGame };
          delete nextAccounts[target.gameId];
        }
        const updated: CartState = {
          ...prev,
          items: nextItems,
          accountsByGame: nextAccounts,
          updatedAt: nowMs,
          ownerUid: currentUid ?? prev.ownerUid,
        };
        nextToSync = updated;
        return updated;
      });
      if (becameEmpty) {
        cancelPendingPush();
        clearLocalStorageCart();
        if (currentUid) void api.delete('/cart').catch(() => undefined);
      } else if (nextToSync && currentUid) {
        scheduleCloudPush(nextToSync);
      }
    },
    [currentUid, cancelPendingPush, scheduleCloudPush]
  );

  const setGameAccount = useCallback(
    (gameId: string, patch: Partial<CartGameAccount>) => {
      let nextToSync: CartState | null = null;
      setState((prev) => {
        if (prev.items.length === 0) return prev;
        const nowMs = Date.now();
        if (isExpired(prev.expiresAt, nowMs)) return emptyCartState();
        const updated: CartState = {
          ...prev,
          accountsByGame: {
            ...prev.accountsByGame,
            [gameId]: mergeAccount(prev.accountsByGame[gameId], patch),
          },
          updatedAt: nowMs,
          ownerUid: currentUid ?? prev.ownerUid,
        };
        nextToSync = updated;
        return updated;
      });
      if (nextToSync && currentUid) scheduleCloudPush(nextToSync);
    },
    [currentUid, scheduleCloudPush]
  );

  const clearCart = useCallback(() => {
    cancelPendingPush();
    clearLocalStorageCart();
    setState(emptyCartState());
    if (currentUid) {
      void api.delete('/cart').catch(() => undefined);
    }
  }, [currentUid, cancelPendingPush]);

  const value = useMemo<CartContextValue>(() => {
    const totalUnits = state.items.reduce((sum, item) => sum + item.quantity, 0);
    const subtotalUsd =
      Math.round(state.items.reduce((sum, item) => sum + item.unitPriceUsd * item.quantity, 0) * 100) /
      100;
    const hasAuto = state.items.some((item) => item.fulfillmentType === 'auto');
    const hasManual = state.items.some((item) => item.fulfillmentType === 'manual');
    return {
      items: state.items,
      accountsByGame: state.accountsByGame,
      totalUnits,
      subtotalUsd,
      hasAuto,
      hasManual,
      isMixed: hasAuto && hasManual,
      expiresAt: state.expiresAt,
      isDrawerOpen,
      openDrawer,
      closeDrawer,
      addItem,
      updateQuantity,
      removeItem,
      setGameAccount,
      clearCart,
    };
  }, [
    state,
    isDrawerOpen,
    openDrawer,
    closeDrawer,
    addItem,
    updateQuantity,
    removeItem,
    setGameAccount,
    clearCart,
  ]);

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart(): CartContextValue {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error('useCart debe usarse dentro de <CartProvider>.');
  return ctx;
}
