/**
 * Estado global del Carrito Global (persiste en localStorage con clave versionada).
 * Regla de dominio: máx. 15 líneas; todos los ítems de un mismo `gameId` comparten
 * una sola cuenta en `accountsByGame[gameId]`.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { ManualFlow } from '@/types/models';
import type { EnrichedFreeFireProfile } from '@/components/PlayerProfileCard';

export const CART_STORAGE_KEY = 'refill_global_cart_v1';
export const MAX_CART_LINES = 15;
export const MAX_CART_LINE_QTY = 10;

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

interface PersistedCart {
  version: 1;
  items: CartItem[];
  accountsByGame: Record<string, CartGameAccount>;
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

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(n)));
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

function loadInitialCart(): { items: CartItem[]; accountsByGame: Record<string, CartGameAccount> } {
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return { items: [], accountsByGame: {} };
    const parsed = JSON.parse(raw) as Partial<PersistedCart>;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.items)) {
      window.localStorage.removeItem(CART_STORAGE_KEY);
      return { items: [], accountsByGame: {} };
    }
    const items = parsed.items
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
    const activeGames = new Set(items.map((item) => item.gameId));
    const accountsByGame: Record<string, CartGameAccount> = {};
    if (parsed.accountsByGame && typeof parsed.accountsByGame === 'object') {
      for (const [gid, acc] of Object.entries(parsed.accountsByGame)) {
        if (activeGames.has(gid)) accountsByGame[gid] = sanitizeAccount(acc);
      }
    }
    return { items, accountsByGame };
  } catch {
    try {
      window.localStorage.removeItem(CART_STORAGE_KEY);
    } catch {
      // Ignorar errores de acceso a localStorage.
    }
    return { items: [], accountsByGame: {} };
  }
}

export function CartProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{
    items: CartItem[];
    accountsByGame: Record<string, CartGameAccount>;
  }>(() => loadInitialCart());
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  useEffect(() => {
    try {
      const payload: PersistedCart = {
        version: 1,
        items: state.items,
        accountsByGame: state.accountsByGame,
      };
      window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignorar errores de cuota / modo incógnito.
    }
  }, [state]);

  const openDrawer = useCallback(() => setIsDrawerOpen(true), []);
  const closeDrawer = useCallback(() => setIsDrawerOpen(false), []);

  const mergeAccount = (
    prev: CartGameAccount | undefined,
    patch: Partial<CartGameAccount> | undefined
  ): CartGameAccount => {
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
  };

  const addItem = useCallback(
    (
      incoming: Omit<CartItem, 'quantity'> & { quantity?: number },
      accountPatch?: Partial<CartGameAccount>
    ): AddCartItemResult => {
      const maxQuantity = clamp(incoming.maxQuantity, 1, MAX_CART_LINE_QTY);
      const requestedQty = clamp(incoming.quantity ?? 1, 1, maxQuantity);
      let result: AddCartItemResult = { ok: true, merged: false, quantity: requestedQty };

      setState((prev) => {
        const existingIndex = prev.items.findIndex((i) => i.productId === incoming.productId);
        const nextAccounts = {
          ...prev.accountsByGame,
          [incoming.gameId]: mergeAccount(prev.accountsByGame[incoming.gameId], accountPatch),
        };

        if (existingIndex >= 0) {
          const existing = prev.items[existingIndex];
          if (maxQuantity === 1) {
            result = { ok: false, reason: 'max_one' };
            return { ...prev, accountsByGame: nextAccounts };
          }
          if (existing.quantity >= maxQuantity) {
            result = { ok: false, reason: 'max_quantity' };
            return { ...prev, accountsByGame: nextAccounts };
          }
          const nextQty = Math.min(maxQuantity, existing.quantity + requestedQty);
          const nextItems = prev.items.map((item, idx) =>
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
          return { items: nextItems, accountsByGame: nextAccounts };
        }

        if (prev.items.length >= MAX_CART_LINES) {
          result = { ok: false, reason: 'max_lines' };
          return prev;
        }

        const nextItem: CartItem = {
          ...incoming,
          maxQuantity,
          quantity: requestedQty,
        };
        result = { ok: true, merged: false, quantity: requestedQty };
        return {
          items: [...prev.items, nextItem],
          accountsByGame: nextAccounts,
        };
      });

      return result;
    },
    []
  );

  const updateQuantity = useCallback((productId: string, quantity: number) => {
    setState((prev) => ({
      ...prev,
      items: prev.items.map((item) =>
        item.productId === productId
          ? { ...item, quantity: clamp(quantity, 1, item.maxQuantity) }
          : item
      ),
    }));
  }, []);

  const removeItem = useCallback((productId: string) => {
    setState((prev) => {
      const target = prev.items.find((item) => item.productId === productId);
      const nextItems = prev.items.filter((item) => item.productId !== productId);
      if (!target || nextItems.some((item) => item.gameId === target.gameId)) {
        return { ...prev, items: nextItems };
      }
      const nextAccounts = { ...prev.accountsByGame };
      delete nextAccounts[target.gameId];
      return { items: nextItems, accountsByGame: nextAccounts };
    });
  }, []);

  const setGameAccount = useCallback((gameId: string, patch: Partial<CartGameAccount>) => {
    setState((prev) => ({
      ...prev,
      accountsByGame: {
        ...prev.accountsByGame,
        [gameId]: mergeAccount(prev.accountsByGame[gameId], patch),
      },
    }));
  }, []);

  const clearCart = useCallback(() => {
    setState({ items: [], accountsByGame: {} });
  }, []);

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
