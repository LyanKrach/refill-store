/**
 * Pantalla de compra.
 *
 * Todo ocurre aquí sin cambiar de página: eliges juego, escribes tu ID,
 * seleccionas paquete y la barra inferior te lleva al pago. Antes había que
 * navegar juego → producto → checkout, y en cada salto se perdía el contexto
 * (sobre todo el ID, que el cliente tenía que volver a escribir si se
 * arrepentía del paquete).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertTriangle,
  BadgeCheck,
  ChevronDown,
  ChevronLeft,
  Flame,
  Gamepad2,
  HelpCircle,
  Loader2,
  Sparkles,
  Tag,
  TrendingUp,
  Zap,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { api, ApiError } from '@/lib/api';
import { useCatalog, useFamilyCatalog, useGameCatalog } from '@/hooks/useCatalog';
import { usePricePreview } from '@/hooks/useOrders';
import { useSavedPlayerIds, useWallet } from '@/hooks/useAccount';
import { WalletMixControl } from '@/features/checkout/WalletMixControl';
import { useDocumentTitle } from '@/hooks/useMisc';
import { recheckVirtualKeyboard } from '@/hooks/useVirtualKeyboardOpen';
import { useAuth } from '@/providers/AuthProvider';
import { useCart } from '@/providers/CartProvider';
import { useConfig } from '@/providers/ConfigProvider';
import { GameSelector } from '@/features/catalog/GameSelector';
import { MuseInfoTooltip } from '@/components/common/MuseInfoTooltip';
import { PackageCard } from '@/features/catalog/PackageCard';
import { PurchaseBar } from '@/features/catalog/PurchaseBar';
import { type EnrichedFreeFireProfile } from '@/components/PlayerProfileCard';
import { VerifiedPlayerCard } from '@/features/catalog/VerifiedPlayerCard';
import {
  PlayerFields,
  cleanValues,
  fieldsAreValid,
  gameFields,
  isRobloxUserGame,
  normalizeRobloxUsername,
} from '@/features/catalog/PlayerFields';
import { resolvePlayerValidationCategory } from '@/features/catalog/validation';
import {
  buildPlayerValidationKey,
  isNumericPlayerIdField,
  isNumericPlayerIdGame,
  normalizePlayerFieldValues,
  normalizePlayerIdInput,
  playerFieldValuesMatch,
} from '@/lib/playerId';
import { stepIndex, useRechargeTour } from '@/features/tour/useRechargeTour';
import { AnimatedBackground } from '@/components/common/Decor';
import { Input } from '@/components/ui/Field';
import { Modal, ConfirmDialog } from '@/components/ui/Modal';
import { ErrorState, FullPageLoader, EmptyState } from '@/components/ui/Feedback';
import { Button, ButtonLink } from '@/components/ui/Button';
import { ROUTES } from '@/lib/constants';
import { readCreatorCode } from '@/lib/creatorCode';
import { cn, hexToRgb } from '@/lib/utils';
import { playUiPop } from '@/lib/uiSounds';
import { getLevelUpEligibility } from '@/lib/freeFireLevelUp';
import { resolveRegionInfo, extractPackageRegionNotice, compareCatalogGames } from '@/lib/regions';
import { isNonRepeatableCartProduct, resolveMaxCartQuantity } from '@/lib/cartProductRules';
import { CurrencyIcon } from '@/components/common/CurrencyIcon';
import { resolveCurrencyVariantVisual } from '@/lib/currencyVisual';
import {
  PUBG_WOW_CHECKOUT_REMINDER,
  classifyPubgMobileProduct,
  isPubgMobileGlobalGame,
  isPubgWowProduct,
} from '@/lib/pubg';
import type { PricePreview, PublicProduct } from '@/types/models';

type Tab = 'auto' | 'wow' | 'evo' | 'manual' | 'level_up';

const ROBLOX_RULES_ACK_KEY = 'refill_roblox_user_rules_ack_v1';

function readRobloxRulesAck(): boolean {
  try {
    return window.localStorage.getItem(ROBLOX_RULES_ACK_KEY) === '1';
  } catch {
    return false;
  }
}

function writeRobloxRulesAck(): void {
  try {
    window.localStorage.setItem(ROBLOX_RULES_ACK_KEY, '1');
  } catch {
    // Si localStorage está bloqueado, se mantiene el estado en memoria de sesión.
  }
}

/**
 * Determina si un producto es un pase único de temporada o una subida de nivel
 * no repetible (se limitan a 1 unidad por cuenta/temporada en la UI).
 */
function isNonRepeatablePass(
  product: { id: string; name?: string; kind?: string; isUnique?: boolean; stackable?: boolean; maxOrderQuantity?: number | null } | null | undefined
): boolean {
  return isNonRepeatableCartProduct(product);
}

function robloxAgeVariantKey(product: Pick<PublicProduct, 'id' | 'name'>): string {
  const name = (product.name || '').trim();
  if (/(?:^|[\s(])18\+(?=$|[\s)])/.test(name)) return '18+';
  if (/(?:^|[\s(])(?:-18|u18)(?=$|[\s)])/i.test(name)) return '-18';
  return product.id;
}

function robloxAgeSortRank(product: Pick<PublicProduct, 'id' | 'name'>): number {
  const variant = robloxAgeVariantKey(product);
  if (variant === '18+') return 0;
  if (variant === '-18') return 1;
  return 2;
}

function getRobuxTotal(product: Pick<PublicProduct, 'amount' | 'bonus' | 'name'> | null, quantity: number): number {
  if (!product) return 0;
  const qty = Math.max(1, quantity || 1);
  const direct = (product.amount || 0) + (product.bonus || 0);
  if (direct > 0) return direct * qty;
  const match = (product.name || '').match(/(\d[\d.,]*)\s*robux/i);
  if (!match) return 0;
  const parsed = Number(match[1].replace(/[.,]/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed * qty : 0;
}

export function GamePage() {
  const { slug } = useParams<{ slug: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { config } = useConfig();
  const { start: startTour, notify: notifyTour } = useRechargeTour();

  const catalog = useGameCatalog(slug);
  const mainCatalog = useCatalog();
  const [carouselStarted, setCarouselStarted] = useState(false);
  const family = catalog.data?.game?.providerFamily ?? 'topup';
  const familyCatalog = useFamilyCatalog(catalog.data?.game ? family : undefined, 12, carouselStarted);
  const savedIds = useSavedPlayerIds();
  const wallet = useWallet();
  const pricePreview = usePricePreview();
  const cart = useCart();

  const [playerValues, setPlayerValues] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState(false);
  const [tab, setTab] = useState<Tab>('auto');
  const [quantity, setQuantity] = useState(1);
  const [couponCode, setCouponCode] = useState('');
  // Precargado desde el enlace del creador: sin esto nadie lo escribiría.
  const [creatorCode, setCreatorCode] = useState(() => readCreatorCode());
  const [codesOpen, setCodesOpen] = useState(false);
  const [changeIdOpen, setChangeIdOpen] = useState(false);
  const [preview, setPreview] = useState<PricePreview | null>(null);
  const [verifyingCoupon, setVerifyingCoupon] = useState(false);
  const [verifyingCreator, setVerifyingCreator] = useState(false);
  const couponInputRef = useRef<HTMLInputElement | null>(null);
  const creatorInputRef = useRef<HTMLInputElement | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const previewRequestSeqRef = useRef(0);
  const lastPreviewCodesRef = useRef<{ coupon: string | null; creator: string | null }>({
    coupon: null,
    creator: readCreatorCode().trim() || null,
  });
  const [useWalletChecked, setUseWalletChecked] = useState(false);
  const [walletAmountUsd, setWalletAmountUsd] = useState<number | undefined>(undefined);
  const [helpOpen, setHelpOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [robloxAge, setRobloxAge] = useState<'18+' | 'U18' | ''>('');
  const [robloxBeforeBuyOpen, setRobloxBeforeBuyOpen] = useState(false);
  const [roblox2FaConfirmed, setRoblox2FaConfirmed] = useState(false);
  const [levelUpConfirmed, setLevelUpConfirmed] = useState(false);
  const [robloxRulesAcked, setRobloxRulesAcked] = useState<boolean>(() => readRobloxRulesAck());
  const [robloxRulesModalChecked, setRobloxRulesModalChecked] = useState(false);
  const [playerValidation, setPlayerValidation] = useState<{
    values: Record<string, string>;
    playerName: string | null;
    region: string | null;
    profile: EnrichedFreeFireProfile | null;
  } | null>(null);
  const [validatingPlayer, setValidatingPlayer] = useState(false);
  const verifyAbortRef = useRef<AbortController | null>(null);
  const verifyTimerRef = useRef<number | null>(null);
  const profileRetryAbortRef = useRef<AbortController | null>(null);
  const profileRetryTimerRef = useRef<number | null>(null);
  const lastSyncedPubgPkgRef = useRef<string | null>(null);
  const lastVerifiedKeyRef = useRef('');
  const verifyPlayerIdRef = useRef<(auto?: boolean) => Promise<void>>(async () => {});

  const clearPendingProfileRetry = () => {
    if (profileRetryTimerRef.current !== null) {
      window.clearTimeout(profileRetryTimerRef.current);
      profileRetryTimerRef.current = null;
    }
    profileRetryAbortRef.current?.abort();
    profileRetryAbortRef.current = null;
  };

  const game = catalog.data?.game;
  const isRobloxUser = isRobloxUserGame(game);
  const isPubgGlobal = isPubgMobileGlobalGame(game);
  // El perfil enriquecido sólo existe para Free Fire; el resto de juegos
  // conserva exactamente su flujo actual.
  const isFreeFireGame = /free[\s-]?fire/i.test(
    `${game?.id ?? ''} ${game?.name ?? ''} ${game?.shortName ?? ''}`
  );
  const games = useMemo(() => {
    if (!game) return [];
    const family = game.providerFamily ?? 'topup';
    const candidates = [...(mainCatalog.data?.games ?? []), ...(familyCatalog.data?.games ?? [])].filter(
      (item) => (item.providerFamily ?? 'topup') === family
    );
    // La portada entrega una muestra pequeña y priorizada por familia. Añade
    // siempre el juego actual si no está en esa muestra (p. ej. una categoría
    // profunda), sin descargar todo el catálogo sólo para el selector.
    const unique = new Map(candidates.map((item) => [item.id, item]));
    unique.set(game.id, game);
    return [...unique.values()].sort(compareCatalogGames);
  }, [game, mainCatalog.data?.games, familyCatalog.data?.games]);

  const loadMoreGames = () => {
    if (!carouselStarted) {
      setCarouselStarted(true);
    } else if (familyCatalog.error) {
      void familyCatalog.refetch();
    } else if (familyCatalog.hasMore && !familyCatalog.isFetching) {
      familyCatalog.loadMore();
    }
  };
  const selectedProductId = searchParams.get('pkg') ?? '';

  const products = useMemo(
    () => (catalog.data?.products ?? []).filter((p) => p.active !== false),
    [catalog.data]
  );

  const isGiftCard = useMemo(() => {
    if (!game) return false;
    const category = (game as any).category || (game as any).type;
    return Boolean(
      game.providerFamily === 'gift_card' ||
      game.providerFamily === 'game_key' ||
      category === 'gift_card' ||
      category === 'giftcard' ||
      (game as any).isGiftCard === true ||
      game.apiGameType === 'giftcard' ||
      game.apiGameType === 'gift_card' ||
      game.requiresPlayerData === false ||
      /gift[\s_-]*card|tarjeta/i.test(game.currencyLabel || '')
    );
  }, [game]);

  const isRobloxGiftCard = useMemo(
    () =>
      isGiftCard &&
      !isRobloxUser &&
      /roblox|robux/i.test(`${game?.id ?? ''} ${game?.name ?? ''} ${game?.shortName ?? ''}`),
    [isGiftCard, isRobloxUser, game]
  );
  const isRobloxUsdCard = game?.id === 'co-gift_card-roblox-us';

  const levelUp = useMemo(
    () => (isGiftCard ? [] : products.filter((p) => p.kind === 'level_up')),
    [isGiftCard, products]
  );

  const isEvoProduct = (name?: string) => /\b(evo|fragmento|caja.*evo)\b/i.test(name || '');

  const pubgGroups = useMemo(() => {
    if (!isPubgGlobal || isGiftCard) return null;
    const uc: PublicProduct[] = [];
    const wow: PublicProduct[] = [];
    const special: PublicProduct[] = [];
    for (const p of products) {
      const group = classifyPubgMobileProduct(p);
      if (group === 'wow') wow.push(p);
      else if (group === 'special') special.push(p);
      else uc.push(p);
    }
    uc.sort((a, b) => (a.amount + (a.bonus || 0)) - (b.amount + (b.bonus || 0)) || a.priceUsd - b.priceUsd);
    wow.sort((a, b) => (a.amount + (a.bonus || 0)) - (b.amount + (b.bonus || 0)) || a.priceUsd - b.priceUsd);
    special.sort((a, b) => a.priceUsd - b.priceUsd || (a.name || '').localeCompare(b.name || '', 'es'));
    return { uc, wow, special };
  }, [isPubgGlobal, isGiftCard, products]);

  const evoProducts = useMemo(() => {
    if (isGiftCard || pubgGroups) return [];
    return products
      .filter((p) => isEvoProduct(p.name))
      .sort((a, b) => a.priceUsd - b.priceUsd);
  }, [isGiftCard, pubgGroups, products]);

  const wowProducts = useMemo(() => (pubgGroups ? pubgGroups.wow : []), [pubgGroups]);

  const specials = useMemo(() => {
    if (isGiftCard) return [];
    if (pubgGroups) return pubgGroups.special;
    const hasAuto = products.some((p) => p.kind !== 'level_up' && !isEvoProduct(p.name) && p.fulfillment === 'auto');
    return products.filter((p) => {
      if (p.kind === 'level_up') return false;
      if (isEvoProduct(p.name)) return false;
      if (p.kind === 'special') return true;
      // Si el juego ofrece recargas directas automatizadas, las ofertas con fulfillment manual son servicios especiales (WhatsApp)
      if (hasAuto && p.fulfillment === 'manual') return true;
      return false;
    });
  }, [isGiftCard, pubgGroups, products]);

  const currencyProducts = useMemo(() => {
    if (isGiftCard) return [];
    if (pubgGroups) return pubgGroups.uc;
    const specialIds = new Set(specials.map((p) => p.id));
    const levelUpIds = new Set(levelUp.map((p) => p.id));
    const evoIds = new Set(evoProducts.map((p) => p.id));
    return products.filter((p) => !specialIds.has(p.id) && !levelUpIds.has(p.id) && !evoIds.has(p.id));
  }, [isGiftCard, pubgGroups, products, specials, levelUp, evoProducts]);

  const availableTabs = useMemo(() => {
    if (isGiftCard) return [];
    const tabs: { key: Tab; label: string; icon: typeof Zap }[] = [];
    if (currencyProducts.length > 0) {
      tabs.push({
        key: 'auto',
        label: game?.currencyLabel || 'Recargas',
        icon: Zap,
      });
    }
    if (wowProducts.length > 0) {
      tabs.push({
        key: 'wow',
        label: 'WOW',
        icon: Gamepad2,
      });
    }
    if (evoProducts.length > 0) {
      tabs.push({
        key: 'evo',
        label: 'Token Evo',
        icon: Flame,
      });
    }
    if (levelUp.length > 0) {
      tabs.push({
        key: 'level_up',
        label: 'Subida de nivel',
        icon: TrendingUp,
      });
    }
    if (specials.length > 0) {
      tabs.push({
        key: 'manual',
        label: evoProducts.length > 0 ? 'Pases y Tarjetas' : 'Especiales',
        icon: Sparkles,
      });
    }
    return tabs;
  }, [isGiftCard, currencyProducts.length, wowProducts.length, evoProducts.length, levelUp.length, specials.length, game?.currencyLabel]);

  // Solo mostrar pestañas si NO es Gift Card y hay más de 1 categoría con paquetes reales
  const showTabs = !isGiftCard && availableTabs.length > 1;

  const activeTab: Tab = useMemo(() => {
    if (!showTabs) return 'auto';
    if (availableTabs.some((t) => t.key === tab)) return tab;
    return availableTabs[0]?.key ?? 'auto';
  }, [showTabs, availableTabs, tab]);

  const tabProductsMap = useMemo<Record<Tab, PublicProduct[]>>(
    () => ({
      auto: currencyProducts,
      wow: wowProducts,
      evo: evoProducts,
      level_up: levelUp,
      manual: specials,
    }),
    [currencyProducts, wowProducts, evoProducts, levelUp, specials]
  );

  const visible = useMemo(() => {
    let list: PublicProduct[];
    if (!showTabs) list = products;
    else list = tabProductsMap[activeTab] ?? currencyProducts;

    // Blindaje defensivo de deduplicación visual:
    // Evita renderizar dos tarjetas repetidas de la misma denominación en la misma pestaña
    const seen = new Map<string, PublicProduct>();
    for (const p of list) {
      const name = (p.name || '').trim();
      const isPkg = p.kind === 'package' || (p.amount > 0 && p.kind !== 'special');
      let key: string;
      if (isPkg && p.amount > 0) {
        key = isRobloxUser
          ? `pkg:${p.amount}:${p.bonus || 0}:${robloxAgeVariantKey(p)}`
          : isPubgGlobal
            ? `pkg:${p.amount}:${p.bonus || 0}:${classifyPubgMobileProduct(p)}`
            : `pkg:${p.amount}:${p.bonus || 0}`;
      } else {
        const clean = name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
        const isBooyahPass = /\bbooyah\b/i.test(name) && !/\btarjeta\b/i.test(name);
        key = isBooyahPass ? `special:${clean}:${p.id}` : `special:${clean}`;
      }

      const existing = seen.get(key);
      if (!existing) {
        seen.set(key, p);
      } else {
        const pHasLetters = /[a-zA-Z]/.test(name);
        const exHasLetters = /[a-zA-Z]/.test(existing.name || '');
        if (pHasLetters && !exHasLetters) {
          seen.set(key, p);
        } else if (pHasLetters === exHasLetters && p.priceUsd < existing.priceUsd) {
          seen.set(key, p);
        }
      }
    }
    let result = Array.from(seen.values());
    if (isRobloxUser) {
      if (robloxAge) {
        const targetVariant = robloxAge === '18+' ? '18+' : '-18';
        result = result.filter((p) => {
          const variant = robloxAgeVariantKey(p);
          return variant === targetVariant || (variant !== '18+' && variant !== '-18');
        });
      }
      result.sort((a, b) => {
        const totalDiff = (a.amount + (a.bonus || 0)) - (b.amount + (b.bonus || 0));
        if (totalDiff !== 0) return totalDiff;
        const ageDiff = robloxAgeSortRank(a) - robloxAgeSortRank(b);
        if (ageDiff !== 0) return ageDiff;
        if (a.priceUsd !== b.priceUsd) return a.priceUsd - b.priceUsd;
        return (a.name || '').localeCompare(b.name || '', 'es');
      });
    }
    return result;
  }, [showTabs, activeTab, products, tabProductsMap, currencyProducts, isRobloxUser, isPubgGlobal, robloxAge]);
  const selected = products.find((item) => item.id === selectedProductId) ?? null;
  const isSelectedPubgWow = isPubgWowProduct(selected, game);
  // Misma regla que `catalog.maxOrderQuantity` en el servidor: las recargas
  // del catálogo de Central One (juegos `co-*` y extras que la sincronización
  // cuelga de Free Fire) se compran de a una; las gift cards pueden ir varias y
  // los productos de Central One sembrados en juegos base conservan su
  // tope de siempre.
  // Misma regla que catalog.maxOrderQuantity en el servidor:
  // Los pases de temporada (ej. Pase Booyah) y las subidas de nivel se limitan
  // a 1 unidad por cuenta (el juego rechaza compras repetidas con not_eligible).
  // Los paquetes regulares de moneda/diamantes y tarjetas semanales/mensuales
  // admiten múltiples unidades (ej: escoger 2 unidades de 110💎 para recargar 220💎).
  const maxQuantity = isNonRepeatablePass(selected) ? 1 : undefined;

  useEffect(() => {
    if (maxQuantity !== undefined && quantity > maxQuantity) {
      setQuantity(maxQuantity);
    }
  }, [maxQuantity, quantity]);

  useDocumentTitle(game ? `Recargar ${game.name}` : 'Recargar');

  const regionInfo = useMemo(
    () => (game ? resolveRegionInfo(game.regionCode || game.region, game.name, game.shortName) : null),
    [game]
  );
  const selectedNotice = selected ? (selected.regionNotice || extractPackageRegionNotice(selected.name)) : null;

  const fields = useMemo(() => gameFields(game), [game]);
  const requiresPlayerData =
    game?.requiresPlayerData !== false &&
    (selected
      ? typeof selected.requiresDeliveryEmail === 'boolean'
        ? selected.requiresDeliveryEmail
        : true
      : game?.providerFamily === 'ia'
        ? false
        : true);
  const idIsValid = !requiresPlayerData || fieldsAreValid(fields, playerValues);
  const roblox2FaField = isRobloxUser
    ? fields.find((field) => field.key === 'additional_information')
    : undefined;
  const roblox2FaActiveSelected =
    !roblox2FaField || (playerValues[roblox2FaField.key] ?? '').trim().toLowerCase() === 'si';
  const robloxAgeMissing = isRobloxUser && !robloxAge;
  const selectedRobuxTotal = isRobloxUser ? getRobuxTotal(selected, quantity) : 0;
  const isRobloxOver500 = isRobloxUser && selectedRobuxTotal > 500;
  const roblox2FaMissingConfirm = isRobloxUser && requiresPlayerData && !roblox2FaConfirmed;
  const primaryField = fields[0];
  const isNumericGame = useMemo(() => isNumericPlayerIdGame(game), [game]);
  const validationCategory = useMemo(() => resolvePlayerValidationCategory(game), [game]);
  // Los juegos de Central One dicen por sí mismos si el proveedor valida el ID
  // (`validatesPlayerId` sale de su cobertura en cada sincronización); el resto
  // sigue con la tabla por nombre de siempre.
  const requiresPlayerValidation =
    game?.provider === 'centralone'
      ? game.requiresPlayerData !== false && game.validatesPlayerId === true
      : Boolean(validationCategory);
  const validationName = validationCategory?.name || game?.name || 'jugador';
  const playerIdVerified = Boolean(
    requiresPlayerValidation &&
      playerValidation &&
      playerFieldValuesMatch(fields, playerValues, playerValidation.values, {
        isRobloxUser,
        isNumericGame,
      })
  );

  const gameSavedIds = (savedIds.data?.playerIds ?? []).filter(
    (saved) => saved.gameId === game?.id
  );

  // Al cambiar de juego se limpia el paquete Y los datos del jugador: ni los
  // `package_id` ni los campos se comparten entre juegos.
  const selectGame = (gameId: string) => {
    if (gameId === game?.id) return;
    setSearchParams({}, { replace: true });
    setQuantity(1);
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    previewRequestSeqRef.current += 1;
    setVerifyingCoupon(false);
    setVerifyingCreator(false);
    setPreview(null);
    setTab('auto');
    setPlayerValues({});
    setPlayerValidation(null);
    setChangeIdOpen(false);
    clearPendingProfileRetry();
    lastVerifiedKeyRef.current = '';
    setRobloxAge('');
    setRoblox2FaConfirmed(false);
    setLevelUpConfirmed(false);
    setTouched(false);
    navigate(ROUTES.game(gameId));
  };

  const verifiedProfileForInput = playerIdVerified ? playerValidation?.profile ?? null : null;
  const selectedLevelUpEligibility = useMemo(
    () => (isFreeFireGame ? getLevelUpEligibility(selected, verifiedProfileForInput) : { blocked: false, kind: null, badge: null, reason: null }),
    [isFreeFireGame, selected, verifiedProfileForInput]
  );
  const isSelectedLevelUpEligible = Boolean(
    isFreeFireGame && selected?.kind === 'level_up' && !selectedLevelUpEligibility.blocked
  );
  const levelUpMissingConfirm = isSelectedLevelUpEligible && !levelUpConfirmed;

  const selectProduct = (product: PublicProduct) => {
    const eligibility = isFreeFireGame
      ? getLevelUpEligibility(product, verifiedProfileForInput)
      : { blocked: false, kind: null, badge: null, reason: null };
    if (eligibility.blocked) {
      toast.error(eligibility.reason || 'Este paquete no está disponible para este ID.');
      return;
    }
    if (selectedProductId !== product.id) {
      playUiPop();
      setLevelUpConfirmed(false);
    }
    const next = new URLSearchParams(searchParams);
    if (selectedProductId === product.id) next.delete('pkg');
    else next.set('pkg', product.id);
    setSearchParams(next, { replace: true });
    setQuantity(1);
  };

  const blurCodeInput = (source: 'coupon' | 'creator', onlyIfTarget = false) => {
    const target = source === 'coupon' ? couponInputRef.current : creatorInputRef.current;
    const active = document.activeElement;
    if (target && active === target) {
      target.blur();
    } else if (
      !onlyIfTarget &&
      active instanceof HTMLElement &&
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
    ) {
      active.blur();
    }
    recheckVirtualKeyboard();
  };

  const runPricePreview = (source: 'coupon' | 'creator' | 'auto') => {
    if (!user || !selected) return;

    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }

    const normalizedCoupon = couponCode.trim() || null;
    const normalizedCreator = creatorCode.trim() || null;
    const couponChanged = normalizedCoupon !== lastPreviewCodesRef.current.coupon;
    const creatorChanged = normalizedCreator !== lastPreviewCodesRef.current.creator;
    lastPreviewCodesRef.current = { coupon: normalizedCoupon, creator: normalizedCreator };

    if (source === 'coupon') {
      setVerifyingCoupon(Boolean(normalizedCoupon));
      setVerifyingCreator(false);
    } else if (source === 'creator') {
      setVerifyingCreator(Boolean(normalizedCreator));
      setVerifyingCoupon(false);
    } else if (couponChanged && !creatorChanged) {
      setVerifyingCoupon(Boolean(normalizedCoupon));
      setVerifyingCreator(false);
    } else if (creatorChanged && !couponChanged) {
      setVerifyingCreator(Boolean(normalizedCreator));
      setVerifyingCoupon(false);
    } else if (couponChanged && creatorChanged) {
      setVerifyingCoupon(Boolean(normalizedCoupon));
      setVerifyingCreator(Boolean(normalizedCreator));
    } else {
      setVerifyingCoupon(false);
      setVerifyingCreator(false);
    }

    const reqId = ++previewRequestSeqRef.current;
    pricePreview.mutate(
      {
        productId: selected.id,
        quantity,
        couponCode: normalizedCoupon,
        creatorCode: normalizedCreator,
        // Sólo cuando el ID está completo: así el cupón se valida contra esa
        // cuenta del juego antes de llegar al pago.
        playerId: idIsValid && primaryField ? (playerValues[primaryField.key] ?? null) : null,
        useWallet: useWalletChecked,
        ...(useWalletChecked && walletAmountUsd !== undefined ? { walletAmountUsd } : {}),
      },
      {
        onSuccess: (data) => {
          if (reqId !== previewRequestSeqRef.current) return;
          setPreview(data);
        },
        onSettled: () => {
          if (reqId !== previewRequestSeqRef.current) return;
          setVerifyingCoupon(false);
          setVerifyingCreator(false);
          if (source === 'coupon' || source === 'creator') {
            blurCodeInput(source, true);
          }
        },
      }
    );
  };

  const handleApplyCode = (source: 'coupon' | 'creator') => {
    blurCodeInput(source);
    if (!user || !selected) return;
    runPricePreview(source);
  };

  // El total real lo calcula el servidor: es el único que conoce el nivel del
  // usuario y puede validar el cupón.
  useEffect(() => {
    if (!user || !selected) {
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      previewRequestSeqRef.current += 1;
      setVerifyingCoupon(false);
      setVerifyingCreator(false);
      setPreview(null);
      return undefined;
    }

    previewTimerRef.current = window.setTimeout(() => {
      previewTimerRef.current = null;
      runPricePreview('auto');
    }, 350);

    return () => {
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, selected?.id, quantity, couponCode, creatorCode, idIsValid, playerValues, useWalletChecked, walletAmountUsd]);

  // La guía interactiva avanza sola tras 800ms cuando el cliente verifica su ID.
  useEffect(() => {
    if (!playerIdVerified) return undefined;
    const timer = window.setTimeout(() => {
      notifyTour('id-verified');
    }, 800);
    return () => window.clearTimeout(timer);
  }, [playerIdVerified, notifyTour]);

  useEffect(() => {
    setRobloxAge('');
    setRobloxBeforeBuyOpen(false);
    setRoblox2FaConfirmed(false);
    setLevelUpConfirmed(false);
    setChangeIdOpen(false);
    clearPendingProfileRetry();
    lastVerifiedKeyRef.current = '';
  }, [game?.id]);

  // Al volver desde checkout con ?pkg=... en PUBG Mobile, sincroniza la pestaña inicial con el paquete.
  useEffect(() => {
    if (!isPubgGlobal || !selected) {
      if (!selected) lastSyncedPubgPkgRef.current = null;
      return;
    }
    if (lastSyncedPubgPkgRef.current === selected.id) return;
    lastSyncedPubgPkgRef.current = selected.id;
    const targetGroup = classifyPubgMobileProduct(selected);
    const targetTab: Tab = targetGroup === 'wow' ? 'wow' : targetGroup === 'special' ? 'manual' : 'auto';
    setTab(targetTab);
  }, [game?.id, isPubgGlobal, selected?.id]);

  // Al cambiar la edad de la cuenta en Roblox por usuario, se deselecciona el paquete
  // si no corresponde a la variante de edad elegida.
  useEffect(() => {
    if (!isRobloxUser || !robloxAge || !selected) return;
    const targetVariant = robloxAge === '18+' ? '18+' : '-18';
    const selectedVariant = robloxAgeVariantKey(selected);
    if ((selectedVariant === '18+' || selectedVariant === '-18') && selectedVariant !== targetVariant) {
      const next = new URLSearchParams(searchParams);
      next.delete('pkg');
      setSearchParams(next, { replace: true });
    }
  }, [isRobloxUser, robloxAge, selected, searchParams, setSearchParams]);

  useEffect(() => () => clearPendingProfileRetry(), []);

  // Si al verificar el jugador el paquete elegido resulta no elegible (Capa 1 o Capa 2),
  // se deselecciona automáticamente y se informa con un toast claro.
  useEffect(() => {
    if (!isFreeFireGame || !selected || !selectedLevelUpEligibility.blocked) return;
    setLevelUpConfirmed(false);
    setQuantity(1);
    const next = new URLSearchParams(searchParams);
    next.delete('pkg');
    setSearchParams(next, { replace: true });
    toast.error(
      selectedLevelUpEligibility.reason ||
        'Este paquete de Aumento de Nivel no está disponible para el ID verificado.'
    );
  }, [
    isFreeFireGame,
    selected,
    selectedLevelUpEligibility.blocked,
    selectedLevelUpEligibility.reason,
    searchParams,
    setSearchParams,
  ]);

  // Al cambiar el ID verificado se resetea la confirmación explícita de compra única.
  const currentPrimaryId = primaryField ? (playerValues[primaryField.key] ?? '').trim() : '';
  useEffect(() => {
    setLevelUpConfirmed(false);
  }, [currentPrimaryId]);

  useEffect(() => {
    if (!game?.id) return;
    if (isRobloxUser) {
      if (!robloxRulesAcked) {
        setRobloxRulesModalChecked(false);
        setHelpOpen(true);
      }
    } else {
      setHelpOpen(false);
    }
  }, [game?.id, isRobloxUser, robloxRulesAcked]);

  useEffect(() => {
    if (selected?.id) notifyTour('package-selected');
  }, [selected?.id, notifyTour]);

  const validationKey = (values: Record<string, string>) =>
    buildPlayerValidationKey(fields, values, { isRobloxUser, isNumericGame });

  // Auto-verificación: sólo con un ID completo, 700 ms después de la última
  // tecla. Cada cambio cancela el temporizador y la petición en curso; el
  // botón «Verificar ID» sigue disponible como respaldo manual.
  useEffect(() => {
    if (!requiresPlayerValidation || !idIsValid || !game) return undefined;
    const key = validationKey(playerValues);
    if (key === lastVerifiedKeyRef.current) return undefined;

    const timer = window.setTimeout(() => {
      verifyTimerRef.current = null;
      void verifyPlayerIdRef.current(true);
    }, 700);
    verifyTimerRef.current = timer;

    return () => {
      window.clearTimeout(timer);
      if (verifyTimerRef.current === timer) verifyTimerRef.current = null;
      verifyAbortRef.current?.abort();
    };
    // `validationKey` ya resume juego, campos y valores.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [game?.id, idIsValid, requiresPlayerValidation, playerValues]);

  if (catalog.isLoading || mainCatalog.isLoading) return <FullPageLoader label="Cargando el catálogo…" />;

  if (catalog.error || !game) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16">
        <ErrorState
          title="No pudimos cargar el catálogo"
          message="Revisa tu conexión e intenta de nuevo."
          action={
            <ButtonLink to={ROUTES.home} variant="secondary">
              Volver al inicio
            </ButtonLink>
          }
        />
      </div>
    );
  }

  const accent = game.accentColor || '#F03030';

  const missingLabel = fields
    .filter((field) => field.required && !(playerValues[field.key] ?? '').trim())
    .map((field) => field.label)
    .join(' y ');

  const continueDisabled =
    !selected ||
    !idIsValid ||
    robloxAgeMissing ||
    !roblox2FaActiveSelected ||
    (requiresPlayerValidation && !playerIdVerified) ||
    selectedLevelUpEligibility.blocked ||
    levelUpMissingConfirm ||
    roblox2FaMissingConfirm;
  const disabledReason = !selected
    ? undefined
    : !idIsValid
      ? `Completa ${missingLabel || primaryField?.label || 'los datos solicitados'} para continuar`
      : robloxAgeMissing
        ? 'Selecciona la edad de la cuenta (18+ o -18) para continuar'
        : !roblox2FaActiveSelected
          ? 'Selecciona "Sí, la tengo activa" en la verificación en 2 pasos para continuar'
          : requiresPlayerValidation && !playerIdVerified
            ? `Verifica tu ID de ${validationName} para continuar`
            : selectedLevelUpEligibility.blocked
              ? selectedLevelUpEligibility.reason || 'Paquete no disponible para esta cuenta'
              : levelUpMissingConfirm
                ? 'Confirma que esta cuenta nunca ha comprado este paquete de Aumento de Nivel'
                : roblox2FaMissingConfirm
                  ? 'Confirma que tienes la 2FA activa y elegiste correctamente 18+ / -18'
                  : undefined;

  const startCheckout = () => {
    if (!selected) return;

    notifyTour('checkout-started');

    // El checkout recibe todo hecho: no vuelve a pedir los datos del jugador.
    navigate(ROUTES.checkout(selected.id), {
      state: {
        playerFields: requiresPlayerData ? cleanValues(fields, playerValues) : {},
        playerIdVerified: requiresPlayerValidation && playerIdVerified,
        playerNickname: playerValidation?.playerName || null,
        quantity,
        couponCode: couponCode.trim() || null,
        creatorCode: creatorCode.trim() || null,
        useWallet: useWalletChecked,
        ...(useWalletChecked && walletAmountUsd !== undefined ? { walletAmountUsd } : {}),
      },
    });
  };

  const handleAddToCart = () => {
    if (!selected || !game) return;
    if (selected.fulfillment === 'instant_inventory') {
      toast.error('Este producto de entrega instantánea se compra directo con "Continuar".');
      return;
    }
    const normalizedValues = normalizePlayerFieldValues(playerValues, fields, {
      isRobloxUser,
      isNumericGame,
    });
    const cleaned = requiresPlayerData ? cleanValues(fields, normalizedValues) : {};
    const primaryKey =
      fields.find((f) => f.providerField === 'player_id')?.key ?? fields[0]?.key ?? 'playerId';
    const secondaryKey = fields.find((f) => f.providerField === 'player_id2')?.key ?? null;
    const deliveryEmailVal = (
      cleaned.deliveryEmail ??
      cleaned.targetEmail ??
      playerValues.deliveryEmail ??
      playerValues.targetEmail ??
      ''
    ).trim();

    const accountPatch = {
      ...(cleaned[primaryKey] ? { playerId: cleaned[primaryKey] } : {}),
      ...(secondaryKey && cleaned[secondaryKey] ? { serverId: cleaned[secondaryKey] } : {}),
      ...(Object.keys(cleaned).length > 0 ? { playerFields: cleaned } : {}),
      ...(playerValidation?.playerName ? { playerNickname: playerValidation.playerName } : {}),
      ...(playerIdVerified
        ? {
            verified: true,
            verifiedRegion: playerValidation?.region ?? null,
            verifiedProfile: playerValidation?.profile ?? null,
          }
        : {}),
      ...(deliveryEmailVal ? { deliveryEmail: deliveryEmailVal } : {}),
    };

    const maxQty = resolveMaxCartQuantity(selected);
    const result = cart.addItem(
      {
        gameId: game.id,
        gameName: game.name,
        gameSlug: slug ?? game.id,
        gameImage: game.logoUrl || game.coverUrl || '',
        productId: selected.id,
        productName: selected.name,
        unitPriceUsd: selected.priceUsd,
        quantity: Math.min(quantity, maxQty),
        maxQuantity: maxQty,
        fulfillmentType: selected.fulfillment,
        manualFlow: selected.manualFlow ?? null,
        providerFamily: game.providerFamily ?? 'topup',
        requiresDeliveryEmail: selected.requiresDeliveryEmail,
        requiresPlayerData,
      },
      Object.keys(accountPatch).length > 0 ? accountPatch : undefined
    );

    if (!result.ok) {
      if (result.reason === 'max_one') {
        toast.error(`«${selected.name}» ya está en tu carrito (máx. 1 por orden).`);
      } else if (result.reason === 'max_lines') {
        toast.error('Tu carrito alcanzó el máximo de 15 líneas.');
      } else {
        toast.error(`Alcanzaste el máximo permitido para «${selected.name}».`);
      }
      return;
    }

    playUiPop();
    toast.success(
      (t) => (
        <div className="flex items-center gap-3">
          <span className="text-sm">
            {result.merged
              ? `Cantidad actualizada (${result.quantity}×) en el carrito.`
              : `«${selected.name}» agregado al carrito.`}
          </span>
          <button
            type="button"
            onClick={() => {
              toast.dismiss(t.id);
              cart.openDrawer();
            }}
            className="shrink-0 rounded-lg bg-neon-red px-2.5 py-1 text-xs font-bold text-white transition hover:brightness-110"
          >
            Ver carrito
          </button>
        </div>
      ),
      { duration: 4000 }
    );
  };

  const confirmRobloxRules = () => {
    if (!robloxRulesModalChecked) return;
    writeRobloxRulesAck();
    setRobloxRulesAcked(true);
    setHelpOpen(false);
  };

  const goToPayment = () => {
    if (isRobloxUser && !robloxRulesAcked) {
      setRobloxRulesModalChecked(false);
      setHelpOpen(true);
      return;
    }

    if (
      !selected ||
      !idIsValid ||
      robloxAgeMissing ||
      !roblox2FaActiveSelected ||
      roblox2FaMissingConfirm ||
      selectedLevelUpEligibility.blocked ||
      levelUpMissingConfirm
    ) {
      setTouched(true);
      if (!idIsValid) {
        toast.error(`Necesitamos tu ${missingLabel || primaryField.label} para continuar.`);
        document.getElementById(`compra-${primaryField.key}`)?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      } else if (robloxAgeMissing) {
        toast.error('Selecciona la edad de la cuenta (18+ o -18) para continuar.');
        document.getElementById('compra-roblox-age')?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      } else if (selectedLevelUpEligibility.blocked) {
        toast.error(selectedLevelUpEligibility.reason || 'Este paquete no está disponible para este ID.');
      } else if (levelUpMissingConfirm) {
        toast.error('Confirma que esta cuenta nunca ha comprado este paquete de Aumento de Nivel.');
        document.getElementById('compra-levelup-confirm')?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      } else if (!roblox2FaActiveSelected) {
        toast.error('Debes tener la verificación en 2 pasos activa para continuar.');
      } else if (roblox2FaMissingConfirm) {
        toast.error('Confirma que tienes la 2FA activa y elegiste correctamente 18+ / -18.');
        document.getElementById('compra-roblox-2fa-confirm')?.scrollIntoView({
          behavior: 'smooth',
          block: 'center',
        });
      }
      return;
    }

    // El proveedor de estos juegos acepta cualquier número y cobra igual: un
    // dígito mal escrito se pierde. Por eso se pide confirmar antes de cobrar.
    if (requiresPlayerData && game.validatesPlayerId === false && !requiresPlayerValidation) {
      setConfirmOpen(true);
      return;
    }

    startCheckout();
  };

  const verifyPlayerId = async (auto = false) => {
    if (!idIsValid || validatingPlayer || !game || !requiresPlayerValidation) {
      if (!auto) setTouched(true);
      return;
    }

    const normalizedValues = normalizePlayerFieldValues(playerValues, fields, {
      isRobloxUser,
      isNumericGame,
    });
    const valuesChanged = fields.some(
      (f) => (normalizedValues[f.key] ?? '') !== (playerValues[f.key] ?? '')
    );
    if (valuesChanged) {
      setPlayerValues(normalizedValues);
    }

    // Manual o automática: cancela cualquier debounce o petición anterior.
    if (verifyTimerRef.current !== null) {
      window.clearTimeout(verifyTimerRef.current);
      verifyTimerRef.current = null;
    }
    verifyAbortRef.current?.abort();
    clearPendingProfileRetry();
    const controller = new AbortController();
    verifyAbortRef.current = controller;

    setValidatingPlayer(true);
    if (!auto) setPlayerValidation(null);
    try {
      const payload = {
        playerId: primaryField ? (normalizedValues[primaryField.key] ?? '').trim() : '',
        zoneId: fields[1] ? (normalizedValues[fields[1].key] ?? '').trim() : undefined,
        fields: cleanValues(fields, normalizedValues),
        // Central One valida contra un producto concreto: el paquete elegido es
        // el más fiel; sin él, el backend usa el primero activo del juego.
        productId: selected?.id,
      };
      const result = await api.post<{
        valid: boolean;
        playerName: string | null;
        region: string | null;
        status?: 'valid' | 'invalid' | 'unverified';
        message?: string;
        profile?: EnrichedFreeFireProfile | null;
      }>(`/games/${encodeURIComponent(game.id)}/validate-player`, payload, {
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;

      if (!result.valid) {
        lastVerifiedKeyRef.current = validationKey(normalizedValues);
        toast.error(
          result.message ||
            `No pudimos confirmar este ID de ${validationName}. Por favor revisa los datos antes de continuar.`
        );
        return;
      }
      const verifiedKey = validationKey(normalizedValues);
      setPlayerValidation({
        values: normalizedValues,
        playerName: result.playerName,
        region: result.region,
        profile: result.profile ?? null,
      });
      lastVerifiedKeyRef.current = verifiedKey;
      if (isFreeFireGame) {
        setChangeIdOpen(false);
        // Si el perfil enriquecido llegó nulo en la primera consulta (ej. frío
        // del worker), hace un único reintento silencioso en segundo plano para
        // hidratar la tarjeta completa sin dejar atrapado al jugador en modo básico.
        if (!result.profile && result.status !== 'unverified') {
          const retryGameId = game.id;
          profileRetryTimerRef.current = window.setTimeout(async () => {
            profileRetryTimerRef.current = null;
            const retryController = new AbortController();
            profileRetryAbortRef.current = retryController;
            try {
              const retryResult = await api.post<{
                valid: boolean;
                profile?: EnrichedFreeFireProfile | null;
              }>(`/games/${encodeURIComponent(retryGameId)}/validate-player`, payload, {
                signal: retryController.signal,
              });
              if (retryController.signal.aborted || !retryResult.valid || !retryResult.profile) {
                return;
              }
              setPlayerValidation((prev) =>
                prev && validationKey(prev.values) === verifiedKey
                  ? { ...prev, profile: retryResult.profile ?? null }
                  : prev
              );
            } catch {
              // Silencioso: la tarjeta básica sigue operativa.
            } finally {
              if (profileRetryAbortRef.current === retryController) {
                profileRetryAbortRef.current = null;
              }
            }
          }, 1200);
        }
      }
      if (result.status === 'unverified') {
        if (!auto) {
          toast(result.message || 'No fue posible verificar el apodo en este momento, pero puedes continuar.', {
            icon: 'ℹ️',
          });
        }
      } else {
        toast.success(
          result.playerName
            ? `Jugador verificado: ${result.playerName}`
            : `ID de ${validationName} verificado.`
        );
      }
    } catch (error) {
      if ((error as Error | null)?.name === 'AbortError') return;
      if (error instanceof ApiError) {
        if (error.status === 422) {
          lastVerifiedKeyRef.current = validationKey(playerValues);
          toast.error(`ID no confirmado en ${validationName}. Por favor revisa los datos con el comprador.`);
          return;
        }
        if (error.status === 400) {
          toast.error(error.message || 'Esta categoría no soporta validación de ID.');
          return;
        }
      }
      toast.error(error instanceof Error ? error.message : 'No se pudo verificar el ID. Revisa tu conexión e intenta de nuevo.');
    } finally {
      if (verifyAbortRef.current === controller) {
        verifyAbortRef.current = null;
        setValidatingPlayer(false);
      }
    }
  };
  verifyPlayerIdRef.current = verifyPlayerId;

  const showFreeFireVerifiedCard = Boolean(isFreeFireGame && playerIdVerified && primaryField);

  return (
    <div className="relative pb-56 md:pb-40">
      <AnimatedBackground className="h-[420px]" />

      <div className="relative mx-auto max-w-3xl px-4 pt-4">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => navigate(ROUTES.home)}
            className="inline-flex items-center gap-1 text-sm text-slate-400 transition hover:text-white"
          >
            <ChevronLeft className="h-4 w-4" aria-hidden />
            Inicio
          </button>

          <button
            type="button"
            onClick={() => startTour(stepIndex('game-select'))}
            className="inline-flex items-center gap-1.5 rounded-full border border-neon-red/30 bg-neon-red/10 px-3.5 py-1.5 text-xs font-bold text-neon-crimson transition hover:bg-neon-red/20"
          >
            <span aria-hidden>🎓</span>
            ¿Primera vez? Enséñame a comprar paso a paso
          </button>
        </div>

        {/* Paso 1 — juego */}
        <section className="mx-1 mb-6" data-tour="game-selector">
          <h2 className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-400">
            <span className="flex h-5 w-5 items-center justify-center rounded-md bg-brand-gradient text-[10px] font-black text-white">
              {1}
            </span>
            {game.providerFamily === 'streaming' || game.providerFamily === 'ia'
              ? 'Servicio seleccionado'
              : 'Selecciona el juego'}
            {game.id === 'ia-muse' && (
              <span className="ml-1 inline-flex items-center gap-1.5 normal-case tracking-normal text-white">
                <span>· Muse</span>
                <MuseInfoTooltip size="sm" />
              </span>
            )}
          </h2>
          <GameSelector games={games} selectedId={game.id} onSelect={selectGame}
            onEnd={loadMoreGames}
            hasMore={!carouselStarted || familyCatalog.hasMore || Boolean(familyCatalog.error)}
            isLoadingMore={carouselStarted && familyCatalog.isFetching} />
        </section>

        {/* Aviso sutil de región si el juego es restringido (omitido en Gift Cards de Roblox USD/GLOBAL para no contradecir el aviso verde) */}
        {regionInfo?.isRegionRestricted &&
          !isRobloxGiftCard &&
          game.providerFamily !== 'streaming' &&
          game.providerFamily !== 'ia' && (
          <div className="mx-1 mb-6 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-950/20 px-3 py-1.5 text-xs text-amber-200">
            <span className="shrink-0" role="img" aria-label="Ubicación">📍</span>
            <span>
              <strong className="font-semibold text-amber-300">Región activa: {regionInfo.regionBadge}</strong> (Válido solo para cuentas de esta región)
            </span>
          </div>
        )}

        {/* Ficha informativa para Gift Cards de Roblox */}
        {isRobloxGiftCard && (
          <div className="mb-6 rounded-2xl border border-emerald-500/30 bg-emerald-950/20 p-4 text-xs leading-relaxed text-emerald-100 max-sm:mb-4">
            <p className="mb-1.5 flex items-center gap-2 text-sm font-bold text-emerald-300">
              <BadgeCheck className="h-4 w-4 shrink-0" aria-hidden />
              <span>
                {isRobloxUsdCard
                  ? 'Gift Card USD de Roblox — Sin contraseña'
                  : 'PIN directo de Robux — Sin contraseña'}
              </span>
            </p>
            <ul className="list-disc space-y-1 pl-5 text-slate-200">
              {isRobloxUsdCard ? (
                <li>
                  Al canjear en{' '}
                  <a
                    href="https://www.roblox.com/es/redeem"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-emerald-300 underline underline-offset-2 hover:text-emerald-200"
                  >
                    https://www.roblox.com/es/redeem
                  </a>{' '}
                  se acredita como <strong>Crédito USD de Roblox</strong>; luego presiona{' '}
                  <strong>&quot;Convertir crédito a Robux&quot;</strong> (sin pedir usuario ni contraseña).
                </li>
              ) : (
                <>
                  <li>
                    Entrega automática de <strong>código/PIN directo de Robux</strong> al instante (no pedimos usuario ni contraseña).
                  </li>
                  <li>
                    Canjeable desde el <strong>navegador</strong> (no desde la app) en{' '}
                    <a
                      href="https://www.roblox.com/es/redeem"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-semibold text-emerald-300 underline underline-offset-2 hover:text-emerald-200"
                    >
                      https://www.roblox.com/es/redeem
                    </a>
                    .
                  </li>
                </>
              )}
              <li>
                Válido solo para cuentas en moneda <strong>USD (Venezuela / EE. UU.)</strong> sin VPN.
              </li>
            </ul>
          </div>
        )}

        {/* Paso 2 — datos de la cuenta. Las gift cards y keys no los piden. */}
        {requiresPlayerData && primaryField && <section className="mb-6 max-sm:mb-4">
          <h2 className="mb-3 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-400 max-sm:mb-2">
            <span className="flex h-5 w-5 items-center justify-center rounded-md bg-brand-gradient text-[10px] font-black text-white">
              {2}
            </span>
            {fields.length > 1
              ? `${Array.from(new Set(fields.map((field) => field.label.trim()))).join(' + ')}`
              : primaryField.label}
          </h2>

          <div
            data-tour="player-id-input"
            data-tour-game={game.name}
            data-tour-id-valid={idIsValid ? 'true' : 'false'}
            data-tour-verifying={validatingPlayer ? 'true' : 'false'}
            data-tour-verified={playerIdVerified ? 'true' : 'false'}
            data-tour-nickname={playerValidation?.playerName ?? ''}
            className="mx-1 rounded-2xl border p-4 transition-colors max-sm:p-3"
            style={{
              borderColor: idIsValid ? accent : 'rgb(31 31 48)',
              background: `linear-gradient(180deg, rgba(${hexToRgb(accent)}, 0.06), transparent)`,
            }}
          >
            {showFreeFireVerifiedCard && primaryField && (
              <VerifiedPlayerCard
                uid={(playerValues[primaryField.key] ?? '').trim()}
                nickname={playerValidation?.playerName ?? ''}
                region={playerValidation?.region}
                profile={playerValidation?.profile ?? null}
                changeOpen={changeIdOpen}
                onToggleChange={() => {
                  const nextOpen = !changeIdOpen;
                  setChangeIdOpen(nextOpen);
                  if (nextOpen) {
                    window.setTimeout(() => {
                      document.getElementById(`compra-${primaryField.key}`)?.focus();
                    }, 80);
                  }
                }}
              />
            )}

            {(!showFreeFireVerifiedCard || changeIdOpen) && (
              <div className={cn(showFreeFireVerifiedCard && 'mt-3 border-t border-base-600/70 pt-3')}>
                <PlayerFields
                  fields={fields}
                  values={playerValues}
                  onChange={(next) => {
                    setPlayerValues(next);
                    if (validationKey(next) !== lastVerifiedKeyRef.current) {
                      lastVerifiedKeyRef.current = '';
                      clearPendingProfileRetry();
                    }
                    if (
                      playerValidation &&
                      !playerFieldValuesMatch(fields, next, playerValidation.values, {
                        isRobloxUser,
                        isNumericGame,
                      })
                    ) {
                      setPlayerValidation(null);
                    }
                  }}
                  showErrors={touched}
                  onBlur={() => setTouched(true)}
                  idPrefix="compra"
                  isRobloxUser={isRobloxUser}
                  isNumericGame={isNumericGame}
                />

                {requiresPlayerValidation && (
                  <div className="mt-3 space-y-2">
                    <div data-tour="verify-id-button" className="w-fit">
                      <Button
                        variant={playerIdVerified ? 'success' : 'secondary'}
                        size="sm"
                        type="button"
                        onClick={() => {
                          lastVerifiedKeyRef.current = '';
                          void verifyPlayerId(false);
                        }}
                        disabled={!idIsValid || validatingPlayer}
                      >
                        {validatingPlayer ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <BadgeCheck className="h-4 w-4" aria-hidden />}
                        {validatingPlayer ? 'Verificando ID…' : playerIdVerified ? 'ID verificado' : 'Verificar ID'}
                      </Button>
                    </div>
                    {playerIdVerified && !isFreeFireGame && (
                      <p
                        className={cn(
                          'flex items-center gap-1.5 text-xs',
                          playerValidation?.playerName ? 'text-emerald-300' : 'text-amber-300'
                        )}
                        role="status"
                        data-tour="verified-player-badge"
                      >
                        <BadgeCheck className="h-4 w-4 shrink-0" aria-hidden />
                        {playerValidation?.playerName ? (
                          <>
                            Cuenta verificada: <span className="font-semibold text-emerald-200">{playerValidation.playerName}</span>
                            {playerValidation?.region ? ` · ${playerValidation.region}` : ''}
                          </>
                        ) : (
                          'Cuenta lista para recargar'
                        )}
                      </p>
                    )}
                  </div>
                )}

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setHelpOpen(true)}
                    className="inline-flex items-center gap-1 text-xs text-neon-crimson hover:underline"
                  >
                    <HelpCircle className="h-3 w-3" aria-hidden />
                    ¿Dónde encuentro mis datos?
                  </button>

                  {gameSavedIds.length > 0 && (
                    <>
                      <span className="text-slate-700">·</span>
                      {gameSavedIds.slice(0, 3).map((saved) => (
                        <button
                          key={saved.id}
                          type="button"
                          onClick={() => {
                            // Un acceso guardado trae el ID y sus campos extra.
                            const primaryNumeric = isNumericPlayerIdField(primaryField, {
                              isRobloxUser,
                              isNumericGame,
                            });
                            const normalizedSavedId = isRobloxUser
                              ? normalizeRobloxUsername(saved.playerId).trim()
                              : normalizePlayerIdInput(saved.playerId, {
                                  numericOnly: primaryNumeric,
                                });
                            const nextValues = normalizePlayerFieldValues(
                              {
                                ...(saved.playerFields ?? {}),
                                [primaryField.key]: normalizedSavedId,
                              },
                              fields,
                              { isRobloxUser, isNumericGame }
                            );
                            setPlayerValues(nextValues);
                            if (validationKey(nextValues) !== lastVerifiedKeyRef.current) {
                              setPlayerValidation(null);
                              clearPendingProfileRetry();
                            }
                            lastVerifiedKeyRef.current = '';
                            setTouched(true);
                          }}
                          className={cn(
                            'rounded-full border px-2.5 py-1 text-xs font-medium transition',
                            normalizePlayerIdInput(playerValues[primaryField.key], {
                              numericOnly: isNumericPlayerIdField(primaryField, {
                                isRobloxUser,
                                isNumericGame,
                              }),
                            }) ===
                              normalizePlayerIdInput(saved.playerId, {
                                numericOnly: isNumericPlayerIdField(primaryField, {
                                  isRobloxUser,
                                  isNumericGame,
                                }),
                              })
                              ? 'border-neon-red bg-neon-red/15 text-white'
                              : 'border-base-600 bg-base-900 text-slate-400 hover:text-white'
                          )}
                        >
                          {saved.label}
                        </button>
                      ))}
                    </>
                  )}
                </div>
              </div>
            )}

            {game.validatesPlayerId === false && !requiresPlayerValidation && (
              <p className="mt-3 flex items-start gap-1.5 rounded-xl bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>
                  En {game.name} la recarga entra en la cuenta que indiques sin comprobación
                  previa. Revisa bien tus datos: una vez enviada no se puede revertir.
                </span>
              </p>
            )}

            {isRobloxUser && (
              <div className="mt-3 space-y-3">
                <div
                  id="compra-roblox-age"
                  className={cn(
                    'rounded-xl border p-3 transition-colors',
                    touched && robloxAgeMissing
                      ? 'border-neon-red/70 bg-neon-red/5'
                      : 'border-base-600 bg-base-900/70'
                  )}
                >
                  <p className="mb-2 text-xs font-semibold text-white">
                    Edad de la cuenta <span className="text-neon-crimson">*</span>
                  </p>
                  <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Edad de la cuenta de Roblox">
                    {(['18+', 'U18'] as const).map((option) => {
                      const active = robloxAge === option;
                      return (
                        <button
                          key={option}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => setRobloxAge(option)}
                          className={cn(
                            'rounded-lg border px-3 py-2 text-center text-sm font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-red/60',
                            active
                              ? 'border-neon-red bg-neon-red/20 text-white shadow-[0_0_0_1px_rgba(240,48,48,0.35)]'
                              : 'border-base-600 bg-base-800 text-slate-300 hover:border-base-500 hover:text-white'
                          )}
                        >
                          {option === 'U18' ? '-18' : option}
                        </button>
                      );
                    })}
                  </div>
                  <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
                    Desde los 16 años verifica tu edad; antes necesitas permiso parental.
                  </p>
                  {touched && robloxAgeMissing && (
                    <p className="mt-1.5 text-[11px] font-medium text-neon-crimson">
                      Debes elegir 18+ o -18 antes de avanzar al pago.
                    </p>
                  )}
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => setRobloxBeforeBuyOpen((prev) => !prev)}
                    aria-expanded={robloxBeforeBuyOpen}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/50',
                      isRobloxOver500
                        ? 'border-amber-400/80 bg-amber-500/15 text-amber-100 ring-1 ring-amber-400/35 hover:bg-amber-500/20'
                        : 'border-amber-500/35 bg-amber-500/10 text-amber-200 hover:border-amber-400/50 hover:bg-amber-500/15'
                    )}
                  >
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-semibold">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden />
                      <span>Antes de comprar (2FA y límites)</span>
                      {isRobloxOver500 && (
                        <span className="rounded-full border border-amber-300/60 bg-amber-400/20 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-100">
                          &gt; 500 Robux: 2FA obligatoria
                        </span>
                      )}
                    </span>
                    <ChevronDown
                      className={cn(
                        'h-4 w-4 shrink-0 text-amber-300 transition-transform',
                        robloxBeforeBuyOpen && 'rotate-180'
                      )}
                      aria-hidden
                    />
                  </button>

                  <AnimatePresence initial={false}>
                    {robloxBeforeBuyOpen && (
                      <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        className="w-full overflow-hidden"
                      >
                        <div
                          className={cn(
                            'mt-2 rounded-xl border p-3 text-xs leading-relaxed text-amber-100/95',
                            isRobloxOver500
                              ? 'border-amber-400/60 bg-amber-500/15'
                              : 'border-amber-500/35 bg-amber-500/10'
                          )}
                        >
                          <ul className="space-y-1.5">
                            <li>
                              <strong className="font-semibold text-white">
                                Activa la 2FA antes de comprar, no después:
                              </strong>{' '}
                              <code className="rounded bg-base-950/60 px-1.5 py-0.5 text-[11px] text-amber-100">
                                Configuración → Seguridad → Verificación en 2 pasos
                              </code>{' '}
                              (por correo o app de autenticación).
                            </li>
                            <li>
                              <strong className="font-semibold text-white">Límites habituales:</strong> sin 2FA{' '}
                              <span className="font-semibold">500</span> Robux/24h y{' '}
                              <span className="font-semibold">1.000</span>/mes; con 2FA (cuentas elegibles) hasta{' '}
                              <strong className="font-semibold text-white">5.000 Robux/24h</strong> y{' '}
                              <strong className="font-semibold text-white">10.000/30 días</strong>.
                            </li>
                            <li className="italic text-amber-200/95">
                              Acepta la transferencia en Roblox. La entrega puede ser parcial.
                            </li>
                          </ul>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

                <div
                  className={cn(
                    'rounded-xl border p-3 transition-colors',
                    isRobloxOver500 && !roblox2FaConfirmed
                      ? 'border-amber-400/80 bg-amber-500/10'
                      : 'border-base-600 bg-base-900/70'
                  )}
                >
                  <label
                    htmlFor="compra-roblox-2fa-confirm"
                    className="flex cursor-pointer select-none items-start gap-2.5 text-xs leading-relaxed text-slate-200"
                  >
                    <input
                      id="compra-roblox-2fa-confirm"
                      type="checkbox"
                      checked={roblox2FaConfirmed}
                      onChange={(event) => setRoblox2FaConfirmed(event.target.checked)}
                      className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-base-500 bg-base-800 accent-[#f03030] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-red/60"
                    />
                    <span>
                      Confirmo que tengo la 2FA activa y elegí correctamente 18+ / -18
                    </span>
                  </label>
                </div>
              </div>
            )}
          </div>
        </section>}

        {/* Códigos se movieron debajo de los paquetes */}

        {/* Paso 3 — paquete */}
        <section className="mx-1" data-tour="package-grid">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3 max-sm:mb-2 max-sm:flex-col max-sm:items-stretch max-sm:gap-2">
            <h2 className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-400">
              <span className="flex h-5 w-5 items-center justify-center rounded-md bg-brand-gradient text-[10px] font-black text-white">
                {requiresPlayerData && primaryField ? 3 : 2}
              </span>
              Elige tu paquete
            </h2>

            {showTabs && (
              <div
                className={cn(
                  'inline-flex rounded-xl border border-base-600 bg-base-800 p-1 max-sm:grid max-sm:w-full max-sm:gap-1',
                  availableTabs.length === 3 ? 'max-sm:grid-cols-3' : 'max-sm:grid-cols-2'
                )}
              >
                {availableTabs.map((t) => {
                  const Icon = t.icon;
                  const isActive = activeTab === t.key;
                  const tabVisual =
                    isPubgGlobal && t.key === 'auto'
                      ? {
                          mode: 'base' as const,
                          source: 'main' as const,
                          key: null,
                          label: game?.currencyLabel || 'UC',
                          imageUrl: game?.currencyIconUrl?.trim() || null,
                          emoji: game?.currencyIcon?.trim() || null,
                          badgeText: null,
                          isSpecial: false,
                        }
                      : isPubgGlobal && t.key === 'wow'
                        ? resolveCurrencyVariantVisual(game, 'wow')
                        : t.key === 'auto' && game?.currencyIconUrl?.trim()
                          ? {
                              mode: 'base' as const,
                              source: 'main' as const,
                              key: null,
                              label: game.currencyLabel || 'Monedas',
                              imageUrl: game.currencyIconUrl.trim(),
                              emoji: null,
                              badgeText: null,
                              isSpecial: false,
                            }
                          : null;
                  const showTabVisual = Boolean(tabVisual && (tabVisual.imageUrl || (t.key === 'wow' && tabVisual.emoji)));
                  return (
                    <button
                      key={t.key}
                      type="button"
                      onClick={() => {
                        if (activeTab !== t.key) {
                          playUiPop();
                          if (selected && !tabProductsMap[t.key].some((item) => item.id === selected.id)) {
                            lastSyncedPubgPkgRef.current = null;
                            const next = new URLSearchParams(searchParams);
                            next.delete('pkg');
                            setSearchParams(next, { replace: true });
                            setQuantity(1);
                            setLevelUpConfirmed(false);
                          }
                        }
                        setTab(t.key);
                      }}
                      className={cn(
                        'inline-flex min-w-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold transition max-sm:justify-center max-sm:px-2',
                        isActive
                          ? 'bg-brand-gradient text-white shadow-glow'
                          : 'text-slate-400 hover:text-white'
                      )}
                    >
                      {showTabVisual ? (
                        <CurrencyIcon
                          game={game}
                          visual={tabVisual}
                          className="h-3.5 w-3.5 text-xs"
                        />
                      ) : (
                        <Icon className="h-3 w-3 shrink-0" aria-hidden />
                      )}
                      <span className="truncate">{t.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {showTabs && activeTab === 'wow' && (
            <div
              role="note"
              className="mb-3 flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-amber-100"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden />
              <p className="min-w-0 break-words">
                <strong className="font-semibold text-amber-200">Atención:</strong> Las Monedas WOW{' '}
                <strong className="font-semibold text-white">no son UC</strong> y{' '}
                <strong className="font-semibold text-white">
                  solo se pueden usar dentro del modo World of Wonder (WOW)
                </strong>
                .
              </p>
            </div>
          )}

          {showTabs && activeTab === 'level_up' && (
            <p className="mb-3 rounded-xl border border-sky-500/25 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">
              Subida de nivel oficial para Free Fire. Se carga de forma directa e instantánea en tu cuenta con tu ID.
            </p>
          )}

          {showTabs && activeTab === 'manual' && (
            <p className="mb-3 rounded-xl border border-green-500/25 bg-green-500/10 px-3 py-2 text-xs text-green-200">
              {specials.every((p) => p.fulfillment === 'auto')
                ? 'Pases y ofertas especiales oficiales. Se acreditan de forma automática a tu cuenta.'
                : specials.some((p) => p.fulfillment === 'auto')
                  ? 'Pases y ofertas especiales. Las recargas instantáneas entran directo a tu ID y las manuales las activa un asesor por WhatsApp.'
                  : 'Estos productos los activa un asesor por WhatsApp. Pagas igual desde la web y al verificarse el pago se abre el chat con todos tus datos ya cargados.'}
            </p>
          )}

          {/* CÓDIGOS DE DESCUENTO (Alineado a la izquierda, ancho completo) */}
          {config?.features.couponsEnabled && (
            <div className="mb-5 flex flex-col items-start w-full">
              <button
                type="button"
                onClick={() => setCodesOpen(!codesOpen)}
                className="flex items-center gap-1.5 text-sm text-slate-400 transition-colors hover:text-white"
              >
                ¿Tienes un código de descuento?
                <ChevronDown
                  className={cn("h-4 w-4 transition-transform", codesOpen && "rotate-180")}
                  aria-hidden
                />
              </button>
              {(!codesOpen && (couponCode || creatorCode)) && (
                <p className="mt-1 text-xs text-emerald-400">
                  {[couponCode, creatorCode].filter(Boolean).join(' · ')} aplicado
                </p>
              )}

              <AnimatePresence>
                {codesOpen && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    className="w-full overflow-hidden"
                  >
                    <div className="mt-4 w-full rounded-2xl border border-base-600 bg-base-900/50 p-4">
                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                        <Input
                          ref={couponInputRef}
                          label="Código de descuento"
                          placeholder="Ingresa tu cupón"
                          value={couponCode}
                          onChange={(event) => setCouponCode(event.target.value.toUpperCase().slice(0, 24))}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && couponCode.trim()) {
                              event.preventDefault();
                              handleApplyCode('coupon');
                            }
                          }}
                          leftIcon={<Tag className="h-4 w-4" aria-hidden />}
                          className="uppercase"
                          error={preview?.couponError ?? null}
                          rightSlot={
                            <Button
                              type="button"
                              size="sm"
                              variant={preview?.couponCode && preview.couponCode === couponCode.trim() ? 'success' : 'secondary'}
                              className="h-7 px-3 text-[11px]"
                              disabled={verifyingCoupon || !couponCode.trim()}
                              onClick={() => handleApplyCode('coupon')}
                            >
                              {verifyingCoupon ? 'Verificando...' : (preview?.couponCode && preview.couponCode === couponCode.trim()) ? 'Aplicado' : 'Aplicar'}
                            </Button>
                          }
                          hint={
                            preview?.couponCode
                              ? <span className="text-emerald-400">Cupón {preview.couponCode} aplicado exitosamente.</span>
                              : !user
                                ? 'Se aplicará al iniciar sesión para pagar.'
                                : 'Escríbelo para aplicarlo al total.'
                          }
                        />

                        {config?.features.creatorsEnabled && (
                          <Input
                            ref={creatorInputRef}
                            label="Código de creador (opcional)"
                            placeholder="Apoya a un creador"
                            value={creatorCode}
                            onChange={(event) => setCreatorCode(event.target.value.toUpperCase().slice(0, 24))}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' && creatorCode.trim()) {
                                event.preventDefault();
                                handleApplyCode('creator');
                              }
                            }}
                            leftIcon={<Sparkles className="h-4 w-4" aria-hidden />}
                            className="uppercase"
                            error={preview?.creatorError ?? null}
                            rightSlot={
                              <Button
                                type="button"
                                size="sm"
                                variant={preview?.creatorCode && preview.creatorCode === creatorCode.trim() ? 'success' : 'secondary'}
                                className="h-7 px-3 text-[11px]"
                                disabled={verifyingCreator || !creatorCode.trim()}
                                onClick={() => handleApplyCode('creator')}
                              >
                                {verifyingCreator ? 'Verificando...' : (preview?.creatorCode && preview.creatorCode === creatorCode.trim()) ? 'Aplicado' : 'Aplicar'}
                              </Button>
                            }
                            hint={
                              preview?.creatorCode
                                ? <span className="text-emerald-400">Apoyando a {preview.creatorCode}.</span>
                                : 'Si viste la tienda en un vídeo, ingresa el código aquí.'
                            }
                          />
                        )}
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}

          {visible.length === 0 ? (
            <EmptyState
              title="Sin paquetes disponibles"
              description="Estamos actualizando el catálogo de este juego."
            />
          ) : (
            <AnimatePresence mode="popLayout">
              <div
                className={
                  visible.length === 1
                    ? 'grid grid-cols-1 gap-2.5 sm:max-w-sm'
                    : 'grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4'
                }
              >
                {visible.map((product, index) => {
                  const eligibility = isFreeFireGame
                    ? getLevelUpEligibility(product, verifiedProfileForInput)
                    : { blocked: false, kind: null, badge: null, reason: null };
                  return (
                    <PackageCard
                      key={product.id}
                      product={product}
                      game={game}
                      index={index}
                      selected={product.id === selectedProductId}
                      disabledBadge={eligibility.badge}
                      disabledReason={eligibility.reason}
                      disabledKind={eligibility.kind}
                      onSelect={() => selectProduct(product)}
                    />
                  );
                })}
              </div>
            </AnimatePresence>
          )}
        </section>

        {isSelectedLevelUpEligible && (
          <div
            id="compra-levelup-confirm"
            className="mx-1 mt-4 rounded-2xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs text-amber-100"
          >
            <p className="mb-2 font-semibold text-amber-200">
              Compra única por ID de jugador: si la cuenta ya reclamó este pase antes en Free Fire, el proveedor rechazará la recarga.
            </p>
            <label
              htmlFor="compra-levelup-confirm-checkbox"
              className="flex cursor-pointer select-none items-start gap-2.5 leading-relaxed text-slate-100"
            >
              <input
                id="compra-levelup-confirm-checkbox"
                type="checkbox"
                checked={levelUpConfirmed}
                onChange={(event) => setLevelUpConfirmed(event.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-amber-400/60 bg-base-800 accent-[#f03030] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/60"
              />
              <span>
                Confirmo que esta cuenta nunca ha comprado este paquete de Aumento de Nivel (compra única por ID)
              </span>
            </label>
          </div>
        )}

        {user && selected && (
          <WalletMixControl
            className="mt-4"
            walletEnabled={wallet.data?.enabled ?? false}
            walletBalanceUsd={wallet.data?.balanceUsd ?? 0}
            orderTotalUsd={preview?.totalUsd ?? selected.priceUsd * quantity}
            useWallet={useWalletChecked}
            onUseWalletChange={setUseWalletChecked}
            walletAmountUsd={walletAmountUsd}
            onWalletAmountUsdChange={setWalletAmountUsd}
            amountDueUsd={preview?.amountDueUsd}
          />
        )}

        {preview && preview.tierPercent > 0 && (
          <p className="mt-3 flex items-center gap-1.5 text-xs text-emerald-300">
            <Sparkles className="h-3.5 w-3.5" aria-hidden />
            Descuento de nivel {preview.tier}: −{preview.tierPercent}%{' '}
            {preview.loyaltyDiscountGroup === 'other' ? '(Gift Cards y otros)' : '(juegos)'} ya
            aplicado.
          </p>
        )}

        {pricePreview.isPending && (
          <p className="mt-3 flex items-center gap-1.5 text-xs text-slate-500">
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
            Actualizando precio…
          </p>
        )}
      </div>

      <PurchaseBar
        game={game}
        product={selected}
        quantity={quantity}
        onQuantityChange={setQuantity}
        totalBs={preview?.totalBs ?? null}
        totalUsd={preview?.amountDueUsd ?? preview?.totalUsd ?? null}
        discountUsd={preview?.discountUsd ?? 0}
        onContinue={goToPayment}
        onAddToCart={handleAddToCart}
        loading={false}
        updatingPrice={pricePreview.isPending}
        disabled={continueDisabled}
        disabledReason={disabledReason}
        warningNote={isSelectedPubgWow ? PUBG_WOW_CHECKOUT_REMINDER : null}
        maxQuantity={maxQuantity}
      />

      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => {
          setConfirmOpen(false);
          startCheckout();
        }}
        title="Confirma tus datos"
        message={
          <div className="space-y-3">
            <p>
              {game.name} acredita la recarga en la cuenta que indiques{' '}
              <strong className="text-white">sin verificarla antes</strong>. Si algún dato está
              mal, la recarga se pierde.
            </p>
            <dl className="space-y-1.5 rounded-xl bg-base-900 px-4 py-3">
              {fields.map((field) => (
                <div key={field.key} className="flex items-center justify-between gap-3">
                  <dt className="text-xs text-slate-400">{field.label}</dt>
                  <dd className="tabular text-sm font-semibold text-white">
                    {field.type === 'password' ? '••••••' : (playerValues[field.key] ?? '—')}
                  </dd>
                </div>
              ))}
            </dl>
            {regionInfo?.isRegionRestricted && (
              <div className="rounded-xl border border-amber-500/50 bg-amber-950/80 p-3 text-xs leading-relaxed text-amber-200">
                <span className="font-bold text-amber-300">⚠️ Restricción de Región:</span> Este producto es exclusivo para cuentas de {regionInfo.regionBadge}. NO funciona en cuentas Globales ni de LATAM/Venezuela.
              </div>
            )}
            {selectedNotice && (
              <div className="rounded-xl border border-amber-500/50 bg-amber-950/80 p-3 text-xs leading-relaxed text-amber-200">
                <span className="font-bold text-amber-300">⚠️ Restricción del paquete:</span> {selectedNotice.replace(/^[⚠️\s]+/, '')}
              </div>
            )}
            {isSelectedPubgWow && (
              <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100">
                <span className="font-bold text-amber-200">⚠️ Recordatorio:</span> {PUBG_WOW_CHECKOUT_REMINDER}
              </div>
            )}
          </div>
        }
        confirmLabel="Están correctos, continuar"
        cancelLabel="Volver a revisar"
      />

      <Modal
        open={helpOpen}
        onClose={() => {
          if (!isRobloxUser || robloxRulesAcked) setHelpOpen(false);
        }}
        dismissible={!isRobloxUser || robloxRulesAcked}
        title={`¿Dónde encuentro mis datos de ${game.name}?`}
        size="sm"
        footer={
          isRobloxUser ? (
            !robloxRulesAcked ? (
              <Button
                type="button"
                variant="primary"
                className="w-full"
                disabled={!robloxRulesModalChecked}
                onClick={confirmRobloxRules}
              >
                Entendido, continuar
              </Button>
            ) : (
              <Button
                type="button"
                variant="secondary"
                className="w-full"
                onClick={() => setHelpOpen(false)}
              >
                Entendido
              </Button>
            )
          ) : undefined
        }
      >
        {isRobloxUser ? (
          <div className="space-y-4">
            <ol className="space-y-3">
              <li className="flex gap-3">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-neon-red/20 text-xs font-bold text-neon-crimson">
                  1
                </span>
                <span className="text-sm text-slate-300">
                  Abre Roblox, verifica tu nombre de usuario exacto y revisa estas reglas antes de comprar.
                </span>
              </li>
            </ol>
            <div className="rounded-xl border border-base-600 bg-base-900/80 p-3.5">
              <p className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-300">
                Reglas clave antes de comprar
              </p>
              <ul className="space-y-2 text-xs leading-relaxed text-slate-300">
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-neon-crimson" aria-hidden />
                  <span>
                    Escribe tu <strong className="font-semibold text-white">nombre de usuario sin @</strong>{' '}
                    (ej.: <code className="rounded bg-base-800 px-1 py-0.5 text-slate-200">Builderman</code>, no{' '}
                    <code className="rounded bg-base-800 px-1 py-0.5 text-slate-200">@Builderman</code>).
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-neon-crimson" aria-hidden />
                  <span>
                    Elige <strong className="font-semibold text-white">18+</strong> o{' '}
                    <strong className="font-semibold text-white">-18</strong> según tu cuenta.{' '}
                    <em>Desde los 16 años verifica tu edad; antes necesitas permiso parental.</em>
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-neon-crimson" aria-hidden />
                  <span>
                    <strong className="font-semibold text-white">
                      Activa la 2FA antes de comprar, no después:
                    </strong>{' '}
                    <code className="rounded bg-base-800 px-1 py-0.5 text-slate-200">
                      Configuración → Seguridad → Verificación en 2 pasos
                    </code>{' '}
                    (por correo o app de autenticación).
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-neon-crimson" aria-hidden />
                  <span>
                    <strong className="font-semibold text-white">Límites habituales:</strong> sin 2FA{' '}
                    500 Robux/24h y 1.000/mes; con 2FA (cuentas elegibles) hasta{' '}
                    <strong className="font-semibold text-white">5.000 Robux/24h</strong> y{' '}
                    <strong className="font-semibold text-white">10.000/30 días</strong>.
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-neon-crimson" aria-hidden />
                  <span>Acepta la transferencia en Roblox. La entrega puede ser parcial.</span>
                </li>
              </ul>
            </div>
            {game.playerIdHelp && (
              <p className="rounded-xl bg-base-900 px-4 py-3 text-xs text-slate-400">
                {game.playerIdHelp}
              </p>
            )}
            {!robloxRulesAcked && (
              <div className="rounded-xl border border-base-600 bg-base-900/80 p-3">
                <label
                  htmlFor="modal-roblox-rules-ack"
                  className="flex cursor-pointer select-none items-start gap-2.5 text-xs leading-relaxed text-slate-200"
                >
                  <input
                    id="modal-roblox-rules-ack"
                    type="checkbox"
                    checked={robloxRulesModalChecked}
                    onChange={(event) => setRobloxRulesModalChecked(event.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-base-500 bg-base-800 accent-[#f03030] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-red/60"
                  />
                  <span>
                    Confirmo que leí y entendí todas las reglas antes de recargar Roblox por usuario.
                  </span>
                </label>
              </div>
            )}
          </div>
        ) : (
          <>
            <ol className="space-y-3">
              {(game.howToFindId.length > 0
                ? game.howToFindId
                : ['Abre el juego.', 'Entra a tu perfil.', 'Copia el ID numérico.']
              ).map((step, index) => (
                <li key={step} className="flex gap-3">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-neon-red/20 text-xs font-bold text-neon-crimson">
                    {index + 1}
                  </span>
                  <span className="text-sm text-slate-300">{step}</span>
                </li>
              ))}
            </ol>
            {game.playerIdHelp && (
              <p className="mt-5 rounded-xl bg-base-900 px-4 py-3 text-xs text-slate-400">
                {game.playerIdHelp}
              </p>
            )}
          </>
        )}
      </Modal>
    </div>
  );
}
