/**
 * Estado global del Carrito Global multicuenta:
 * - Identidad de línea: `(gameId, productId, normalizedPlayerId, normalizedServerId)`.
 * - Persiste en `localStorage` (`refill_global_cart_v1`) con TTL estricto de 24 h.
 * - Migra carritos legados (sin `playerId` por ítem) desde `accountsByGame`.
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
import {
  CART_MAX_LINES,
  CART_MAX_LINE_QTY,
  addCartLine,
  createEmptyAccountData,
  deriveLegacyAccountsByGame,
  hydrateLegacyCartItems,
  mergeCartLinesForSync,
  removeCartLine,
  updateCartAccountGroup,
  updateCartLineQty,
  type CartGameAccountData,
  type CartItemData,
} from '@/lib/cartLogic';
import type { ManualFlow } from '@/types/models';
import type { EnrichedFreeFireProfile } from '@/components/PlayerProfileCard';

export const CART_STORAGE_KEY = 'refill_global_cart_v1';
export const CART_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CART_LINES = CART_MAX_LINES;
export const MAX_CART_LINE_QTY = CART_MAX_LINE_QTY;

const SYNC_DEBOUNCE_MS = 600;
const PULL_COOLDOWN_MS = 15_000;
const EXPIRY_CHECK_INTERVAL_MS = 60_000;

export interface CartGameAccount extends CartGameAccountData {
  verifiedProfile: EnrichedFreeFireProfile | null;
}

export interface CartItem extends CartItemData {
  manualFlow?: ManualFlow | null;
  verifiedProfile?: EnrichedFreeFireProfile | null;
}

export function createEmptyGameAccount(): CartGameAccount {
  return {
    ...createEmptyAccountData(),
    verifiedProfile: null,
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
  items: Array<Omit<CartItem, 'lineId'> & { lineId?: string }>;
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
  | { ok: true; merged: boolean; quantity: number; lineId: string }
  | { ok: false; reason: 'max_lines' | 'max_one' | 'max_quantity' };

export interface UpdateAccountGroupResult {
  nextAccountKey: string;
  merged: boolean;
  clampedProducts: string[];
}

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
    item: Omit<CartItem, 'quantity' | 'lineId'> & { quantity?: number; lineId?: string },
    accountPatch?: Partial<CartGameAccount>
  ) => AddCartItemResult;
  updateQuantity: (lineId: string, quantity: number) => void;
  removeItem: (lineId: string) => void;
  updateAccountGroup: (
    accountKey: string,
    patch: Partial<CartGameAccount>
  ) => UpdateAccountGroupResult;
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

function isExpired(expiresAt: number | null, nowMs = Date.now()): boolean {
  return expiresAt !== null && Number.isFinite(expiresAt) && nowMs >= expiresAt;
}

function isValidRawCartItem(value: unknown): value is Omit<CartItem, 'lineId'> & { lineId?: string } {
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

function sanitizeProfile(rawProfile: unknown): EnrichedFreeFireProfile | null {
  if (
    rawProfile &&
    typeof rawProfile === 'object' &&
    !Array.isArray(rawProfile) &&
    typeof (rawProfile as Record<string, unknown>).uid === 'string' &&
    typeof (rawProfile as Record<string, unknown>).nickname === 'string'
  ) {
    return rawProfile as EnrichedFreeFireProfile;
  }
  return null;
}

function sanitizeAccountPartial(raw: unknown): Partial<CartGameAccount> {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const safeRecord = (input: unknown): Record<string, string> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  };
  return {
    playerId: typeof obj.playerId === 'string' ? obj.playerId : '',
    serverId: typeof obj.serverId === 'string' ? obj.serverId : '',
    playerNickname: typeof obj.playerNickname === 'string' ? obj.playerNickname : '',
    playerFields: safeRecord(obj.playerFields),
    verified: obj.verified === true,
    verifiedRegion: typeof obj.verifiedRegion === 'string' ? obj.verifiedRegion : null,
    verifiedProfile: sanitizeProfile(obj.verifiedProfile),
    deliveryEmail: typeof obj.deliveryEmail === 'string' ? obj.deliveryEmail : '',
    targetEmail: typeof obj.targetEmail === 'string' ? obj.targetEmail : '',
    contactPhone: typeof obj.contactPhone === 'string' ? obj.contactPhone : '',
    manualData: safeRecord(obj.manualData),
  };
}

function sanitizeLegacyAccountsMap(rawMap: unknown): Record<string, Partial<CartGameAccount>> {
  const out: Record<string, Partial<CartGameAccount>> = {};
  if (rawMap && typeof rawMap === 'object') {
    for (const [gid, acc] of Object.entries(rawMap as Record<string, unknown>)) {
      out[gid] = sanitizeAccountPartial(acc);
    }
  }
  return out;
}

function sanitizeAndMigrateItems(
  rawItems: unknown[],
  rawAccountsByGame?: unknown
): { items: CartItem[]; accountsByGame: Record<string, CartGameAccount> } {
  const validRaw = rawItems.filter(isValidRawCartItem).map((item) => ({
    ...item,
    verifiedProfile: sanitizeProfile(item.verifiedProfile),
  }));
  const legacyAccounts = sanitizeLegacyAccountsMap(rawAccountsByGame);
  const items = hydrateLegacyCartItems<CartItem>(validRaw, legacyAccounts).map((item) => ({
    ...item,
    verifiedProfile: sanitizeProfile(item.verifiedProfile),
  }));
  const accountsByGame = deriveLegacyAccountsByGame(items) as Record<string, CartGameAccount>;
  return { items, accountsByGame };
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
    const { items, accountsByGame } = sanitizeAndMigrateItems(
      parsed.items,
      parsed.accountsByGame
    );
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
      accountsByGame,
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

        if (pendingPushRef.current && localValid) return;

        if (!remoteValid) {
          if (localValid && local.ownerUid === uid) {
            clearLocalStorageCart();
            setState(emptyCartState());
          } else if (localValid && !local.ownerUid) {
            const owned: CartState = { ...local, ownerUid: uid };
            setState(owned);
            persistToCloud(owned, uid);
          } else if (!localValid && local.items.length > 0) {
            clearLocalStorageCart();
            setState(emptyCartState());
          }
          return;
        }

        const { items: remoteItems, accountsByGame: remoteAccounts } = sanitizeAndMigrateItems(
          remote!.items,
          remote!.accountsByGame
        );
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
          const localIsNewer = (local.updatedAt ?? 0) >= remote!.updatedAt;
          const mergedItems = mergeCartLinesForSync(local.items, remoteItems, localIsNewer);
          const mergedAccounts = deriveLegacyAccountsByGame(mergedItems) as Record<
            string,
            CartGameAccount
          >;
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
      incoming: Omit<CartItem, 'quantity' | 'lineId'> & { quantity?: number; lineId?: string },
      accountPatch?: Partial<CartGameAccount>
    ): AddCartItemResult => {
      const nowMs = Date.now();
      const basePrev =
        stateRef.current.items.length > 0 && isExpired(stateRef.current.expiresAt, nowMs)
          ? emptyCartState()
          : stateRef.current;

      const outcome = addCartLine<CartItem>(basePrev.items, incoming, accountPatch);
      if (!outcome.ok) {
        return { ok: false, reason: outcome.reason };
      }

      const wasEmpty = basePrev.items.length === 0;
      const createdAt = wasEmpty ? nowMs : (basePrev.createdAt ?? nowMs);
      const expiresAt = wasEmpty
        ? nowMs + CART_TTL_MS
        : (basePrev.expiresAt ?? createdAt + CART_TTL_MS);
      const nextState: CartState = {
        items: outcome.items,
        accountsByGame: deriveLegacyAccountsByGame(outcome.items) as Record<string, CartGameAccount>,
        createdAt,
        updatedAt: nowMs,
        expiresAt,
        ownerUid: currentUid ?? basePrev.ownerUid,
      };
      stateRef.current = nextState;
      setState(nextState);
      if (currentUid) scheduleCloudPush(nextState);
      return {
        ok: true,
        merged: outcome.merged,
        quantity: outcome.quantity,
        lineId: outcome.lineId,
      };
    },
    [currentUid, scheduleCloudPush]
  );

  const updateQuantity = useCallback(
    (lineId: string, quantity: number) => {
      const current = stateRef.current;
      if (current.items.length === 0) return;
      const nowMs = Date.now();
      if (isExpired(current.expiresAt, nowMs)) {
        setState(emptyCartState());
        return;
      }
      const nextItems = updateCartLineQty(current.items, lineId, quantity);
      const nextState: CartState = {
        ...current,
        items: nextItems,
        accountsByGame: deriveLegacyAccountsByGame(nextItems) as Record<string, CartGameAccount>,
        updatedAt: nowMs,
        ownerUid: currentUid ?? current.ownerUid,
      };
      stateRef.current = nextState;
      setState(nextState);
      if (currentUid) scheduleCloudPush(nextState);
    },
    [currentUid, scheduleCloudPush]
  );

  const removeItem = useCallback(
    (lineId: string) => {
      const current = stateRef.current;
      const nextItems = removeCartLine(current.items, lineId);
      if (nextItems.length === 0) {
        cancelPendingPush();
        clearLocalStorageCart();
        const empty = emptyCartState();
        stateRef.current = empty;
        setState(empty);
        if (currentUid) void api.delete('/cart').catch(() => undefined);
        return;
      }
      const nowMs = Date.now();
      const nextState: CartState = {
        ...current,
        items: nextItems,
        accountsByGame: deriveLegacyAccountsByGame(nextItems) as Record<string, CartGameAccount>,
        updatedAt: nowMs,
        ownerUid: currentUid ?? current.ownerUid,
      };
      stateRef.current = nextState;
      setState(nextState);
      if (currentUid) scheduleCloudPush(nextState);
    },
    [currentUid, cancelPendingPush, scheduleCloudPush]
  );

  const updateAccountGroup = useCallback(
    (accountKey: string, patch: Partial<CartGameAccount>): UpdateAccountGroupResult => {
      const current = stateRef.current;
      if (current.items.length === 0) {
        return { nextAccountKey: accountKey, merged: false, clampedProducts: [] };
      }
      const nowMs = Date.now();
      if (isExpired(current.expiresAt, nowMs)) {
        setState(emptyCartState());
        return { nextAccountKey: accountKey, merged: false, clampedProducts: [] };
      }
      const outcome = updateCartAccountGroup<CartItem>(current.items, accountKey, patch);
      const nextState: CartState = {
        ...current,
        items: outcome.items,
        accountsByGame: deriveLegacyAccountsByGame(outcome.items) as Record<
          string,
          CartGameAccount
        >,
        updatedAt: nowMs,
        ownerUid: currentUid ?? current.ownerUid,
      };
      stateRef.current = nextState;
      setState(nextState);
      if (currentUid) scheduleCloudPush(nextState);
      return {
        nextAccountKey: outcome.nextAccountKey,
        merged: outcome.merged,
        clampedProducts: outcome.clampedProducts,
      };
    },
    [currentUid, scheduleCloudPush]
  );

  const clearCart = useCallback(() => {
    cancelPendingPush();
    clearLocalStorageCart();
    const empty = emptyCartState();
    stateRef.current = empty;
    setState(empty);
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
      updateAccountGroup,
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
    updateAccountGroup,
    clearCart,
  ]);

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart(): CartContextValue {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error('useCart debe usarse dentro de <CartProvider>.');
  return ctx;
}
