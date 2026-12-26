/**
 * Máquina de estados del asistente de recargas.
 *
 * Reutiliza los hooks y funciones reales de la tienda, sin duplicar lógica:
 *   - `useCatalog` / `useFamilyCatalog`: juegos por categoría y base de la búsqueda.
 *   - `useGameCatalog(slug)`: paquetes del juego elegido.
 *   - `gameFields` / `fieldsAreValid` / `cleanValues`: datos de cuenta de cada juego.
 *   - `useCreateOrder`: crea la orden real y congela la tasa.
 *   - `useVerifyPayment` + `useLiveOrder`: verifica la referencia y sigue la orden en vivo.
 *
 * Flujo: bienvenida → categoría → juego → paquete → datos del jugador → resumen →
 * (sesión) → método de pago → orden → referencia → verificación → entrega.
 * En cualquier momento previo al pago el cliente puede escribir para buscar.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { groupProducts, useCatalog, useFamilyCatalog, useGameCatalog } from '@/hooks/useCatalog';
import {
  useCancelOrder,
  useCreateOrder,
  useLiveOrder,
  usePricePreview,
  useVerifyPayment,
} from '@/hooks/useOrders';
import {
  cleanValues,
  fieldOptions,
  fieldsAreValid,
  gameFields,
  normalizeFieldValue,
} from '@/features/catalog/PlayerFields';
import { resolveFazerValidationCategory } from '@/features/catalog/validation';
import { useAuth } from '@/providers/AuthProvider';
import { useConfig } from '@/providers/ConfigProvider';
import { api, ApiError, isGatewayTimeout } from '@/lib/api';
import { readCreatorCode, clearCreatorCode } from '@/lib/creatorCode';
import { formatBs, formatProductBadge, formatStockIndicator, formatUsd, formatRefillCoins } from '@/lib/format';
import { errorMessage, openWhatsapp } from '@/lib/utils';
import { buildTelegramOrderUrl, buildTelegramSupportUrl } from '@/lib/support';
import { matchCategory, searchGames, isWalletQuery } from './fuzzy';
import { useDualBotConfig } from './useChatbotConfig';
import {
  PHONE_PATTERN,
  liveOrderMessages,
  methodLabel,
  paymentInstructionMessages,
  paymentMethodOptions,
  referenceRules,
} from './paymentMessages';
import type { CreateOrderResponse, Game, Order, PlayerField, PricePreview, PublicProduct } from '@/types/models';
import type { ChatFamily, ChatMessage, ChatOption, ChatPaymentMethod, ChatStep } from './types';

/** Pausa simulada de «escribiendo…» antes de cada respuesta del bot. */
const BOT_DELAY_MS = 500;
const PAGE_SIZE = 6;
/** Tamaño de página al descargar el catálogo de una categoría (misma clave de caché en todo el chat). */
const POOL_PAGE_SIZE = 50;
/** Tope de juegos descargados por categoría, para no pedir catálogos sin fin. */
const MAX_POOL_GAMES = 600;

const FAMILIES: ChatFamily[] = ['topup', 'gift_card', 'game_key', 'streaming', 'ia'];

// Sin «Game Keys»: Central One no vende claves y las de FazerCards se
// retiraron. La familia sigue en `FAMILIES` por si el admin crea alguna a mano
// (aparece en las búsquedas), pero no se ofrece un botón que lleve a una lista vacía.
const CATEGORY_OPTIONS: ChatOption[] = [
  { id: 'cat:topup', label: '🎮 Juegos' },
  { id: 'cat:streaming', label: '📺 Streaming' },
  { id: 'cat:ia', label: '✨ IA · Muse' },
  { id: 'cat:gift_card', label: '🎁 Gift Cards' },
  { id: 'cat:wallet', label: '💰 RefillCoins' },
];

const CATEGORY_LABEL: Record<ChatFamily, string> = {
  topup: 'juegos',
  gift_card: 'gift cards',
  game_key: 'game keys',
  streaming: 'servicios de streaming',
  ia: 'servicios de IA',
};

const DELIVERY_EMAIL_FALLBACK_FIELD: PlayerField = {
  key: 'deliveryEmail',
  label: 'Correo de entrega',
  pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$',
  help: 'Ingresa un correo electrónico válido para transferir tu cuenta.',
  placeholder: 'tu@correo.com',
  type: 'email',
  providerField: 'player_id',
  required: true,
  sensitive: false,
};

function isManualServiceFamily(family: Game['providerFamily']): boolean {
  return family === 'streaming' || family === 'ia';
}

function isProductOutOfStock(item: PublicProduct): boolean {
  return (
    item.active === false ||
    item.stock === 0 ||
    item.inStock === false ||
    item.availability === 'out_of_stock' ||
    item.availableStock === 0
  );
}

function productRequiresData(selected: Game, chosen: PublicProduct): boolean {
  if (typeof chosen.requiresDeliveryEmail === 'boolean') {
    return chosen.requiresDeliveryEmail;
  }
  if (isManualServiceFamily(selected.providerFamily)) {
    return false;
  }
  return selected.requiresPlayerData !== false;
}

function fieldsForSelection(selected: Game, chosen: PublicProduct): PlayerField[] {
  if (!productRequiresData(selected, chosen)) return [];
  const declared = gameFields(selected);
  if (chosen.requiresDeliveryEmail === true) {
    const emailField = declared.find(
      (field) =>
        field.key === 'deliveryEmail' ||
        field.key === 'targetEmail' ||
        field.type === 'email'
    );
    return [emailField ?? DELIVERY_EMAIL_FALLBACK_FIELD];
  }
  return declared;
}

function familyIcon(family: Game['providerFamily']): string {
  if (family === 'streaming') return '📺';
  if (family === 'ia') return '✨';
  if (family === 'gift_card') return '🎁';
  if (family === 'game_key') return '🔑';
  return '🎮';
}

const MENU_ACTION: ChatOption = { id: 'menu', label: '⬅️ Menú principal' };

type Pending =
  | { kind: 'category'; family: ChatFamily }
  | { kind: 'search'; text: string }
  | { kind: 'packages' };

interface PagedList<T> {
  items: T[];
  shown: number;
}

function gameCards(games: Game[]): ChatOption[] {
  return games.map((game) => ({
    id: `game:${game.id}`,
    label: game.name,
    accent: game.accentColor || undefined,
    imageUrl: game.coverUrl || game.logoUrl || undefined,
    family: game.providerFamily,
    badge:
      game.providerFamily === 'ia'
        ? (game.regionBadge || 'SIN VPN')
        : game.providerFamily === 'streaming'
          ? 'STREAMING'
          : undefined,
    hint: game.minPriceUsd != null ? `Desde ${formatUsd(game.minPriceUsd)}` : undefined,
  }));
}

function productCards(products: PublicProduct[], selectedGame?: Game | null): ChatOption[] {
  return products.map((product) => {
    const outOfStock = isProductOutOfStock(product);
    const badgeLabel = formatProductBadge(product) ?? undefined;
    const stockInfo = outOfStock
      ? { label: 'AGOTADO', tone: 'sold_out' as const }
      : formatStockIndicator(product.availableStock ?? product.stock);
    return {
      id: `pkg:${product.id}`,
      label: product.name,
      badge: badgeLabel,
      stockLabel: stockInfo?.label,
      stockTone: stockInfo?.tone,
      disabled: outOfStock,
      imageUrl: selectedGame?.coverUrl || selectedGame?.logoUrl || undefined,
      family: selectedGame?.providerFamily,
      hint: outOfStock
        ? 'Sin stock ahora'
        : `${formatUsd(product.priceUsd)} · ${formatBs(product.priceBs)}`,
    };
  });
}

export function useRefillChatBot() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [step, setStep] = useState<ChatStep>('welcome');
  const [isTyping, setIsTyping] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);

  const [game, setGame] = useState<Game | null>(null);
  const [product, setProduct] = useState<PublicProduct | null>(null);
  const [walletAmount, setWalletAmount] = useState<number | null>(null);
  const [fieldIndex, setFieldIndex] = useState(0);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});

  // Fase 3: pago.
  const [busy, setBusy] = useState(false);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [contactPhone, setContactPhone] = useState('');
  const [orderData, setOrderData] = useState<CreateOrderResponse | null>(null);
  const [finalOrder, setFinalOrder] = useState<Order | null>(null);
  const [attempts, setAttempts] = useState(0);
  const lastAnnounced = useRef<string | null>(null);

  // Cupón, saldo a favor y última cotización del servidor para el resumen.
  const couponRef = useRef('');
  const walletRef = useRef(false);
  const previewRef = useRef<PricePreview | null>(null);
  const previewMutation = usePricePreview();

  const { user, me, isStaff, signInWithGoogle } = useAuth();
  const { config, effectiveMaintenanceMode } = useConfig();
  const createOrder = useCreateOrder();
  const verifyPayment = useVerifyPayment(orderData?.order.id);
  const cancelOrder = useCancelOrder();
  // Mientras el despacho está en curso el estado cambia solo: se escucha en vivo.
  const liveOrder = useLiveOrder(finalOrder?.id, finalOrder ?? undefined);

  const nextId = useRef(1);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const started = useRef(false);
  const gameList = useRef<PagedList<Game>>({ items: [], shown: 0 });
  const productList = useRef<PagedList<PublicProduct>>({ items: [], shown: 0 });

  // ---------------------------------------------------------------------------
  // Datos reales del catálogo
  // ---------------------------------------------------------------------------

  const catalog = useCatalog();

  // Las categorías se descargan bajo demanda: al tocar una, o todas al buscar.
  const [enabledFamilies, setEnabledFamilies] = useState<ChatFamily[]>([]);
  const topup = useFamilyCatalog('topup', POOL_PAGE_SIZE, enabledFamilies.includes('topup'));
  const giftCards = useFamilyCatalog('gift_card', POOL_PAGE_SIZE, enabledFamilies.includes('gift_card'));
  const gameKeys = useFamilyCatalog('game_key', POOL_PAGE_SIZE, enabledFamilies.includes('game_key'));
  const streaming = useFamilyCatalog('streaming', POOL_PAGE_SIZE, enabledFamilies.includes('streaming'));
  const ia = useFamilyCatalog('ia', POOL_PAGE_SIZE, enabledFamilies.includes('ia'));
  const familyQueries = { topup, gift_card: giftCards, game_key: gameKeys, streaming, ia };

  const gameCatalog = useGameCatalog(game?.id);

  // La categoría está lista cuando se descargaron todas sus páginas (o falló).
  const ready = Object.fromEntries(
    FAMILIES.map((family) => {
      const query = familyQueries[family];
      const done = enabledFamilies.includes(family) && (!query.isLoading || Boolean(query.error));
      return [family, done];
    })
  ) as Record<ChatFamily, boolean>;
  const readyKey = FAMILIES.map((family) => (ready[family] ? '1' : '0')).join('');

  // Descarga las páginas restantes de las categorías activas, una a una.
  useEffect(() => {
    FAMILIES.forEach((family) => {
      const query = familyQueries[family];
      if (
        enabledFamilies.includes(family) &&
        query.hasMore &&
        !query.isFetching &&
        !query.error &&
        (query.data?.games.length ?? 0) < MAX_POOL_GAMES
      ) {
        query.loadMore();
      }
    });
  });

  /** Todos los juegos conocidos, sin repetir, ordenados como en la tienda. */
  const buildPool = (): Game[] => {
    const unique = new Map<string, Game>();
    [
      ...(topup.data?.games ?? []),
      ...(giftCards.data?.games ?? []),
      ...(gameKeys.data?.games ?? []),
      ...(streaming.data?.games ?? []),
      ...(ia.data?.games ?? []),
      ...(catalog.data?.games ?? []),
    ].forEach((item) => {
      if (item.active === false || (item.productCount !== undefined && item.productCount <= 0)) return;
      if (!unique.has(item.id)) unique.set(item.id, item);
    });
    return [...unique.values()].sort((a, b) => a.sortOrder - b.sortOrder);
  };

  // ---------------------------------------------------------------------------
  // Utilidades de mensajes
  // ---------------------------------------------------------------------------

  const clearTimers = useCallback(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  }, []);

  const push = (message: Omit<ChatMessage, 'id'>) => {
    setMessages((current) => [...current, { ...message, id: nextId.current++ }]);
  };

  /** Encola mensajes del bot con retardo, mostrando el indicador de escritura. */
  const botSay = (items: Omit<ChatMessage, 'id' | 'from'>[], onDone?: () => void) => {
    setIsTyping(true);
    if (items.length === 0) {
      setIsTyping(false);
      onDone?.();
      return;
    }
    items.forEach((item, index) => {
      const timer = setTimeout(() => {
        push({ ...item, from: 'bot' });
        if (index === items.length - 1) {
          setIsTyping(false);
          onDone?.();
        }
      }, BOT_DELAY_MS * (index + 1));
      timers.current.push(timer);
    });
  };

  // ---------------------------------------------------------------------------
  // Pasos
  // ---------------------------------------------------------------------------

  const askCategory = (intro?: string) => {
    setStep('menu');
    setGame(null);
    setProduct(null);
    setWalletAmount(null);
    botSay([
      {
        text: intro ?? '¿Qué quieres recargar o comprar hoy?',
        options: CATEGORY_OPTIONS,
        optionsVariant: 'buttons',
      },
    ]);
  };

  const askWalletAmount = (intro?: string) => {
    setStep('wallet_amount');
    setGame(null);
    setProduct(null);
    botSay([
      {
        text: intro ?? '¿Cuántas RefillCoins quieres recargar a tu cuenta (1 USD = 1 RC)? Elige un monto rápido o escríbelo en USD o Bs (ej: 5, 20 usd, 400 bs):',
        options: [
          { id: 'wallet_amount:2', label: '2 RC ($2)', hint: config?.rate ? `${formatBs(2 * config.rate)} Bs` : undefined },
          { id: 'wallet_amount:5', label: '5 RC ($5)', hint: config?.rate ? `${formatBs(5 * config.rate)} Bs` : undefined },
          { id: 'wallet_amount:10', label: '10 RC ($10)', hint: config?.rate ? `${formatBs(10 * config.rate)} Bs` : undefined },
          { id: 'wallet_amount:20', label: '20 RC ($20)', hint: config?.rate ? `${formatBs(20 * config.rate)} Bs` : undefined },
          { id: 'wallet_amount:50', label: '50 RC ($50)', hint: config?.rate ? `${formatBs(50 * config.rate)} Bs` : undefined },
        ],
        optionsVariant: 'buttons',
        actions: [MENU_ACTION],
      },
    ]);
  };

  /** Muestra la siguiente página de la lista de juegos activa. */
  const showGamePage = (text: string, extraActions: ChatOption[] = []) => {
    const list = gameList.current;
    const page = list.items.slice(list.shown, list.shown + PAGE_SIZE);
    list.shown += page.length;
    const remaining = list.items.length - list.shown;

    setStep('games');
    botSay([
      {
        text,
        options: gameCards(page),
        optionsVariant: 'games',
        actions: [
          ...(remaining > 0 ? [{ id: 'more:games', label: `Ver más (${remaining})` }] : []),
          ...extraActions,
          MENU_ACTION,
        ],
      },
    ]);
  };

  const presentGames = (items: Game[], text: string, extraActions: ChatOption[] = []) => {
    gameList.current = { items, shown: 0 };
    showGamePage(text, extraActions);
  };

  const showProductPage = (text: string, selectedGame: Game | null = game) => {
    const list = productList.current;
    const page = list.items.slice(list.shown, list.shown + PAGE_SIZE);
    list.shown += page.length;
    const remaining = list.items.length - list.shown;
    const isService = isManualServiceFamily(selectedGame?.providerFamily);

    setStep('packages');
    botSay([
      {
        text,
        options: productCards(page, selectedGame),
        optionsVariant: 'list',
        actions: [
          ...(remaining > 0 ? [{ id: 'more:packages', label: `Ver más (${remaining})` }] : []),
          ...(selectedGame ? [{ id: `open_game:${selectedGame.id}`, label: '🔗 Ver ficha completa' }] : []),
          { id: 'back:games', label: isService ? '⬅️ Cambiar servicio' : '⬅️ Cambiar de juego' },
          MENU_ACTION,
        ],
      },
    ]);
  };

  const askField = (selected: Game, chosen: PublicProduct, index: number, prefix?: string) => {
    const field = fieldsForSelection(selected, chosen)[index];
    if (!field) return;
    const hint = field.placeholder ? ` (${field.placeholder})` : '';
    // Las listas cerradas de Central One (servidores) no tienen desplegable en
    // el chat: se enumeran para que el cliente escriba una que exista.
    const options = fieldOptions(field);
    const choices = options.length
      ? ` Opciones: ${options.slice(0, 15).map((option) => option.label).join(', ')}${options.length > 15 ? '…' : ''}.`
      : '';
    const optional = field.required ? '' : ' Es opcional: escribe «no» para omitirlo.';
    setStep('fields');
    botSay([
      {
        text: `${prefix ?? ''}Escribe tu ${field.label}${hint}.${choices}${optional}`,
        actions: [MENU_ACTION],
      },
    ]);
  };

  const verifyPlayerAndFinish = async (selected: Game, chosen: PublicProduct, values: Record<string, string>) => {
    // Nunca validar ID de jugador para Streaming, IA o productos que solo piden correo.
    if (isManualServiceFamily(selected.providerFamily) || chosen.requiresDeliveryEmail === true) {
      finish(selected, chosen, values);
      return;
    }

    const isFreeFire = selected.id === 'free-fire' || (selected as any).slug === 'free-fire' || selected.id === 'freefire' || selected.name?.toLowerCase().includes('free fire');
    const validationCategory = resolveFazerValidationCategory(selected);
    const validatesPlayerId = selected.validatesPlayerId === true || Boolean(validationCategory);
    
    if (isFreeFire || validatesPlayerId) {
      const gFields = gameFields(selected);
      const playerIdKey = gFields.find(f => f.key === 'playerId' || f.key.toLowerCase().includes('id'))?.key || gFields[0]?.key;
      const playerId = playerIdKey ? values[playerIdKey] : null;
      const zoneIdKey = gFields.find(f => f.key !== playerIdKey && (f.key.toLowerCase().includes('zone') || f.key.toLowerCase().includes('server')))?.key;
      const zoneId = zoneIdKey ? values[zoneIdKey] : undefined;

      if (playerId) {
        console.log('[ChatBot] Verificando jugador:', { gameId: selected.id, playerId, zoneId });
        
        setBusy(true);
        push({ from: 'bot', text: '🔍 Verificando cuenta...', progress: true });
        try {
          const result = await api.post<{
            valid: boolean;
            playerName: string | null;
            region: string | null;
          }>(`/games/${encodeURIComponent(selected.id)}/validate-player`, {
            playerId,
            zoneId,
            fields: values,
          });
          
          setBusy(false);
          if (!result.valid) {
            setStep('fields');
            setFieldValues({});
            setFieldIndex(0);
            botSay([
              {
                text: `❌ No pudimos encontrar ninguna cuenta con el ID ${playerId}. Por favor verifica tu ID e ingrésalo nuevamente o pulsa en Soporte.`,
                actions: [
                  { id: 'wa', label: '💬 Soporte' },
                  MENU_ACTION,
                ],
              },
            ]);
            return;
          }

          const namePart = result.playerName || 'Desconocido';
          const regionPart = result.region ? ` (${result.region})` : '';
          const verifiedName = `${namePart}${regionPart}`;
          push({ from: 'bot', text: `✅ Cuenta verificada: ${verifiedName}` });
          
          values['_nick'] = verifiedName;
          finish(selected, chosen, values);
        } catch (error) {
          setBusy(false);
          // HTTP 422 usually falls into catch block as ApiError or we can treat it here
          setStep('fields');
          setFieldValues({});
          setFieldIndex(0);
          botSay([
            {
              text: `❌ No pudimos encontrar ninguna cuenta con el ID ${playerId}. Por favor verifica tu ID e ingrésalo nuevamente o pulsa en Soporte.`,
              actions: [
                { id: 'wa', label: '💬 Soporte' },
                MENU_ACTION,
              ],
            },
          ]);
        }
        return;
      }
    }

    finish(selected, chosen, values);
  };

  /**
   * Consulta el precio real al servidor (nivel, cupón y saldo), igual que el
   * checkout de la web, para que el resumen muestre lo que realmente se cobrará.
   * Sin sesión no hay cotización: se muestra el precio de lista.
   */
  const fetchPreview = (
    selected: Game,
    chosen: PublicProduct,
    values: Record<string, string>,
    done: (quote: PricePreview | null) => void
  ) => {
    if (!user) {
      previewRef.current = null;
      done(null);
      return;
    }

    const fields = fieldsForSelection(selected, chosen);
    const requiresData = fields.length > 0;
    const isService = isManualServiceFamily(selected.providerFamily);
    const primary = fields[0];
    setBusy(true);
    previewMutation.mutate(
      {
        productId: chosen.id,
        couponCode: couponRef.current || null,
        creatorCode: readCreatorCode() || null,
        useWallet: walletRef.current,
        playerId: !isService && requiresData && primary ? (values[primary.key] ?? null) : null,
      },
      {
        onSuccess: (quote) => {
          setBusy(false);
          if (walletRef.current && !(quote.walletEnabled && quote.walletBalanceUsd > 0)) {
            walletRef.current = false;
          }
          previewRef.current = quote;
          done(quote);
        },
        onError: () => {
          setBusy(false);
          previewRef.current = null;
          done(null);
        },
      }
    );
  };

  const finish = (selected: Game, chosen: PublicProduct, values: Record<string, string>) => {
    const fields = fieldsForSelection(selected, chosen);
    const requiresData = fields.length > 0;
    const isService = isManualServiceFamily(selected.providerFamily);
    const lines = fields
      .filter((field) => values[field.key])
      .map((field) => `• ${field.label}: ${field.sensitive || field.type === 'password' ? '••••••' : values[field.key]}`);

    if (values['_nick']) {
      lines.push(`• Cuenta: ${values['_nick']}`);
    }

    if (chosen.isRegionLocked || chosen.regionNotice) {
      lines.unshift(`⚠️ IMPORTANTE: ${chosen.regionNotice || `Este producto solo es canjeable en cuentas de región ${chosen.region || 'indicada'}.`}\n`);
    }

    fetchPreview(selected, chosen, values, (quote) => {
      let notice = '';
      if (quote?.couponError && couponRef.current) {
        notice = `⚠️ ${quote.couponError} `;
        couponRef.current = '';
      }

      const priceLines = quote
        ? [
            `💵 Subtotal: ${formatUsd(quote.subtotalUsd)}`,
            ...(quote.discountUsd > 0
              ? [`🏷️ Descuento${quote.couponCode ? ` (${quote.couponCode})` : ''}: -${formatUsd(quote.discountUsd)}`]
              : []),
            ...(quote.creatorCode && quote.discountUsd > 0 ? [`🎬 Código de creador: ${quote.creatorCode}`] : []),
            ...(quote.walletAppliedUsd > 0 ? [`🪙 RefillCoins: -${formatRefillCoins(quote.walletAppliedUsd)}`] : []),
            quote.amountDueUsd <= 0
              ? '✅ Total: $0.00 (cubierto con tus RefillCoins)'
              : `💳 Total a pagar: ${formatUsd(quote.amountDueUsd)} · ${formatBs(quote.totalBs)}`,
          ]
        : [`💵 ${formatUsd(chosen.priceUsd)} · ${formatBs(chosen.priceBs)}`];

      const editDataAction: ChatOption | null = !requiresData
        ? null
        : chosen.requiresDeliveryEmail === true
          ? { id: 'edit:id', label: '✉️ Cambiar correo' }
          : { id: 'edit:id', label: '✏️ Cambiar ID' };

      const actions: ChatOption[] = [
        {
          id: 'pay',
          label: quote && quote.amountDueUsd <= 0 ? '✅ Pagar con RefillCoins' : '💳 Continuar al pago',
        },
        { id: `open_checkout:${chosen.id}`, label: '🔗 Abrir en checkout web' },
        ...(config?.features.couponsEnabled
          ? [
              couponRef.current
                ? { id: 'coupon:clear', label: '🗑️ Quitar código' }
                : { id: 'coupon:ask', label: '🎟️ Código de descuento' },
            ]
          : []),
        ...(quote?.walletEnabled && quote.walletBalanceUsd > 0
          ? [
              {
                id: 'wallet:toggle',
                label: walletRef.current
                  ? '🪙 No usar mis RefillCoins'
                  : `🪙 Usar mis RefillCoins (${formatRefillCoins(quote.walletBalanceUsd)})`,
              },
            ]
          : []),
        ...(editDataAction ? [editDataAction] : []),
        { id: 'edit:pkg', label: '📦 Cambiar paquete' },
        { id: 'back:games', label: '⬅️ Volver' },
      ];

      const confirmText =
        selected.providerFamily === 'ia' && chosen.requiresDeliveryEmail === true
          ? '¿Todo correcto? Revisa bien tu correo: transferiremos tu cuenta privada de Muse IA directamente allí.'
          : isService
            ? '¿Todo correcto? Al verificar el pago coordinamos la entrega manual rápida de tu servicio.'
            : requiresData
              ? '¿Todo correcto? Revisa bien los datos: la recarga entra en la cuenta que indicaste.'
              : '¿Todo correcto? Continúa al pago para recibir tu producto.';

      setStep('summary');
      botSay([
        {
          text: [
            isService ? 'Este es el resumen de tu pedido:' : 'Este es el resumen de tu recarga:',
            `${familyIcon(selected.providerFamily)} ${selected.name}`,
            `📦 ${chosen.name}`,
            ...priceLines,
            ...lines,
          ].join('\n'),
        },
        {
          text: `${notice}${confirmText}`,
          actions,
        },
      ]);
    });
  };

  /** Vuelve a pintar el resumen con el cupón o el saldo actualizados. */
  const resummary = () => {
    if (game && product) finish(game, product, fieldValues);
    else if (walletAmount) finishWalletTopup(walletAmount);
  };

  const finishWalletTopup = (amountUsd: number) => {
    const amountBs = amountUsd * (config?.rate ?? 1);
    const priceLines = [
      `💵 Monto a recargar: ${formatUsd(amountUsd)}`,
      `💳 Total a pagar: ${formatUsd(amountUsd)} · ${formatBs(amountBs)}`,
    ];

    const actions: ChatOption[] = [
      { id: 'pay', label: '💳 Continuar al pago' },
      { id: 'edit:wallet_amount', label: '✏️ Cambiar monto' },
      { id: 'menu', label: '⬅️ Menú principal' },
    ];

    setStep('summary');
    botSay([
      {
        text: [
          'Este es el resumen de tu recarga de RefillCoins (1 USD = 1 RC):',
          '🪙 Producto: RefillCoins',
          ...priceLines,
        ].join('\n'),
      },
      {
        text: '¿Todo correcto? Tus RefillCoins se acreditarán automáticamente al verificar el pago.',
        actions,
      },
    ]);
  };

  // ---------------------------------------------------------------------------
  // Pago: sesión → teléfono (si aplica) → método → orden → referencia
  // ---------------------------------------------------------------------------

  const needsPhone = product?.fulfillment === 'manual' && product.manualFlow === 'phone';

  const askAuth = (text: string) => {
    setStep('auth');
    botSay([
      {
        text,
        actions: [
          { id: 'auth:google', label: '🔐 Continuar con Google' },
          { id: 'auth:login', label: '🔑 Entrar con Correo / Teléfono' },
          { id: 'menu', label: '⬅️ Menú principal' },
        ],
      },
    ]);
  };

  const askMethod = () => {
    if (effectiveMaintenanceMode && !isStaff) {
      botSay([
        {
          text: config?.features.maintenanceMessage || 'Estamos en mantenimiento. Intenta de nuevo más tarde.',
          actions: [MENU_ACTION],
        },
      ]);
      return;
    }

    setStep('method');
    botSay([
      {
        text: '¿Cómo vas a pagar?',
        options: paymentMethodOptions(config),
        optionsVariant: 'buttons',
        actions: [MENU_ACTION],
      },
    ]);
  };

  const askPhone = (prefix = '') => {
    setStep('phone');
    botSay([
      {
        text: `${prefix}Este producto lo activa nuestro equipo a mano. Escribe tu número de WhatsApp o Telegram para contactarte si hace falta (ej: 0412-0000000).`,
        actions: [MENU_ACTION],
      },
    ]);
  };

  /** Tras el resumen: sesión → teléfono → método. */
  const continueToPayment = (signedIn: boolean) => {
    if (!signedIn) {
      askAuth('Para generar tu orden y guardar tu historial necesitas iniciar sesión.');
      return;
    }
    if (needsPhone && !PHONE_PATTERN.test((contactPhone || me?.profile.phone || '').trim())) {
      askPhone();
      return;
    }
    goToMethodOrPay();
  };

  /**
   * Si el saldo a favor cubre el 100% no hay nada que transferir: se crea la
   * orden sin método de pago y queda pagada. Si no, se pregunta cómo pagar.
   */
  const goToMethodOrPay = () => {
    const quote = previewRef.current;
    const coveredByWallet = walletRef.current && quote !== null && quote.amountDueUsd <= 0;
    if (coveredByWallet && (!effectiveMaintenanceMode || isStaff)) {
      createOrderFor();
      return;
    }
    askMethod();
  };

  const askReference = (payment: CreateOrderResponse['payment'], intro?: string) => {
    const rules = referenceRules(payment);
    setStep('reference');
    botSay([
      {
        text: `${intro ?? ''}Ingresa aquí el número de referencia bancaria una vez completado el pago:${
          rules.isBinance ? ' (código de la operación de Binance Pay)' : ''
        }`,
        actions: [{ id: 'cancel:order', label: '✖️ Cancelar orden' }],
      },
    ]);
  };

  const createOrderFor = (method?: ChatPaymentMethod) => {
    if (walletAmount !== null) {
      setBusy(true);
      push({ from: 'bot', text: 'Creando tu orden de recarga…', progress: true });

      api.post<CreateOrderResponse>('/orders/topup', {
        amountUsd: walletAmount,
        ...(method ? { paymentMethod: method } : {}),
      })
      .then((data) => {
        setBusy(false);
        setOrderData(data);
        setAttempts(0);
        lastAnnounced.current = null;

        botSay(paymentInstructionMessages(data.payment, data.order.code), () =>
          askReference(data.payment)
        );
      })
      .catch((error) => {
        setBusy(false);
        setStep('method');

        if (error instanceof ApiError && error.code === 'unauthenticated') {
          askAuth('Tu sesión expiró. Inicia sesión otra vez para continuar.');
          return;
        }

        const tooMany =
          error instanceof ApiError &&
          (error.details as { code?: string } | undefined)?.code === 'too_many_open_orders';

        botSay([
          {
            text: tooMany
              ? 'Tienes demasiadas órdenes abiertas sin pagar. Págalas o cancélalas en «Mis órdenes» y vuelve a intentarlo.'
              : `No pude crear la orden: ${errorMessage(error)}`,
            actions: [
              { id: 'pay', label: '🔄 Reintentar' },
              { id: 'menu', label: '⬅️ Menú principal' },
            ],
          },
        ]);
      });
      return;
    }

    if (!game || !product) return;
    const fields = fieldsForSelection(game, product);
    const requiresData = fields.length > 0;
    const deliveryEmail =
      product.requiresDeliveryEmail === true
        ? (fieldValues.deliveryEmail ?? fieldValues.targetEmail ?? '').trim() || null
        : null;
    setBusy(true);
    push({ from: 'bot', text: 'Creando tu orden…', progress: true });

    createOrder.mutate(
      {
        gameId: game.id,
        productId: product.id,
        playerFields: requiresData ? cleanValues(fields, fieldValues) : {},
        quantity: 1,
        couponCode: couponRef.current || null,
        creatorCode: readCreatorCode() || null,
        contactPhone: needsPhone ? (contactPhone || me?.profile.phone || '').trim() : null,
        deliveryEmail,
        ...(method ? { paymentMethod: method } : {}),
        useWallet: walletRef.current,
      },
      {
        onSuccess: (data) => {
          setBusy(false);
          setOrderData(data);
          setAttempts(0);
          lastAnnounced.current = null;

          // Pagada íntegra por otra vía: no hay nada que transferir.
          if (data.payment.amountBs <= 0) {
            couponRef.current = '';
    clearCreatorCode();
    walletRef.current = false;
            push({
              from: 'bot',
              text: `✅ ¡Orden ${data.order.code} pagada con tus RefillCoins! Estamos procesando tu recarga.`,
            });
            setFinalOrder(data.order);
            setStep('monitoring');
            return;
          }

          couponRef.current = '';
    clearCreatorCode();
    walletRef.current = false;

          botSay(paymentInstructionMessages(data.payment, data.order.code), () =>
            askReference(data.payment)
          );
        },
        onError: (error) => {
          setBusy(false);
          setStep('method');

          if (error instanceof ApiError && error.code === 'unauthenticated') {
            askAuth('Tu sesión expiró. Inicia sesión otra vez para continuar.');
            return;
          }

          const tooMany =
            error instanceof ApiError &&
            (error.details as { code?: string } | undefined)?.code === 'too_many_open_orders';

          botSay([
            {
              text: tooMany
                ? 'Tienes demasiadas órdenes abiertas sin pagar. Págalas o cancélalas en «Mis órdenes» y vuelve a intentarlo.'
                : `No pude crear la orden: ${errorMessage(error)}`,
              actions: [
                { id: 'pay', label: '🔄 Reintentar' },
                { id: 'menu', label: '⬅️ Menú principal' },
              ],
            },
          ]);
        },
      }
    );
  };

  const submitReference = (rawText: string) => {
    if (!orderData) return;
    const { payment } = orderData;
    const rules = referenceRules(payment);
    const reference = rules.sanitize(rawText);

    push({ from: 'user', text: reference || rawText });

    if (!rules.isValid(reference)) {
      botSay([
        {
          text: rules.invalidMessage,
          actions: [{ id: 'cancel:order', label: '✖️ Cancelar orden' }],
        },
      ]);
      return;
    }

    if (payment.expiresAt < Date.now()) {
      botSay([
        {
          text: 'Esta orden expiró. Crea una nueva para que el monto se calcule con la tasa vigente.',
          actions: [{ id: 'menu', label: '🔁 Hacer otra recarga' }],
        },
      ]);
      setStep('done');
      return;
    }

    setBusy(true);
    push({ from: 'bot', text: 'Verificando pago…', progress: true });

    verifyPayment.mutate(reference, {
      onSuccess: (result) => {
        setBusy(false);
        lastAnnounced.current = null;
        setFinalOrder(result.order);
        setStep('monitoring');
      },
      onError: (error) => {
        setBusy(false);

        // El proxy corta antes de que el servidor termine: no es un fallo, la
        // orden casi siempre sigue su curso. Se pasa a escuchar en vivo.
        if (isGatewayTimeout(error)) {
          lastAnnounced.current = null;
          setFinalOrder({ ...orderData.order, status: 'verifying' });
          setStep('monitoring');
          return;
        }

        if (error instanceof ApiError && error.code === 'unauthenticated') {
          askAuth('Tu sesión expiró. Inicia sesión y vuelve a enviar la referencia.');
          setStep('auth');
          return;
        }

        setAttempts((current) => current + 1);

        // Tras un pago parcial la orden pide sólo la diferencia.
        const details = (error as ApiError).details ?? {};
        const paid = details.paidBs;
        const pending = details.pendingBs;
        const expiresAt = details.expiresAt;
        if (typeof paid === 'number' || typeof expiresAt === 'number') {
          setOrderData({
            ...orderData,
            payment: {
              ...orderData.payment,
              ...(typeof expiresAt === 'number' ? { expiresAt } : {}),
              ...(typeof paid === 'number' ? { paidBs: paid } : {}),
              ...(typeof pending === 'number' ? { amountBs: pending } : {}),
            },
          });
        }

        const providerDown = error instanceof ApiError && error.code === 'provider_error';
        setStep('reference');
        botSay([
          {
            text: providerDown
              ? 'El verificador de pagos no responde. Intenta de nuevo en un minuto.'
              : `No pude verificar el pago: ${errorMessage(error)}`,
            actions: [
              { id: 'retry:ref', label: '🔄 Reintentar referencia' },
              { id: 'cancel:order', label: '✖️ Cancelar orden' },
            ],
          },
        ]);
      },
    });
  };

  // Anuncia en el chat cada cambio de estado de la orden (una sola vez por estado).
  useEffect(() => {
    if (step !== 'monitoring') return;
    const current = liveOrder ?? finalOrder;
    if (!current || lastAnnounced.current === current.status) return;

    const items = liveOrderMessages(current, config?.supportUrl, config);
    if (!items) return;

    lastAnnounced.current = current.status;
    // Los avisos de progreso salen al instante; los finales, con la pausa habitual.
    if (current.status === 'verifying' || current.status === 'paid' || current.status === 'dispatching') {
      items.forEach((item) => push({ ...item, from: 'bot' }));
      return;
    }
    if (current.status === 'payment_rejected') setStep('reference');
    else setStep('done');
    botSay(items);
    // `push` y `botSay` sólo usan setters y refs: no hace falta listarlos.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, liveOrder, finalOrder, config?.supportUrl]);

  // Si el usuario inicia sesión mientras el bot esperaba autenticación (step === 'auth'),
  // cerramos el modal, confirmamos en el chat y avanzamos directamente al paso del pago.
  const prevUser = useRef(user);
  useEffect(() => {
    const wasLoggedOut = !prevUser.current;
    prevUser.current = user;

    if (wasLoggedOut && user && step === 'auth') {
      setAuthModalOpen(false);
      const name = user.displayName?.split(' ')[0] || '';
      botSay(
        [
          {
            text: name
              ? `¡Hola, ${name}! Sesión iniciada correctamente.`
              : '¡Sesión iniciada correctamente!',
          },
        ],
        () => {
          continueToPayment(true);
        }
      );
    }
  }, [user, step]);

  // ---------------------------------------------------------------------------
  // Resolución de intenciones pendientes (cuando ya hay datos)
  // ---------------------------------------------------------------------------

  const resolveCategory = (family: ChatFamily) => {
    const games = buildPool().filter((item) => (item.providerFamily ?? 'topup') === family);
    if (games.length === 0) {
      botSay([
        {
          text: `Ahora mismo no hay ${CATEGORY_LABEL[family]} disponibles. Prueba con otra categoría.`,
          options: CATEGORY_OPTIONS,
          optionsVariant: 'buttons',
        },
      ]);
      setStep('menu');
      return;
    }
    presentGames(games, `Estos son los ${CATEGORY_LABEL[family]} disponibles. Elige uno o escribe el nombre:`);
  };

  const resolveSearch = (text: string) => {
    if (isWalletQuery(text)) {
      askWalletAmount();
      return;
    }

    const pool = buildPool();
    const matches = searchGames(text, pool);
    const category = matchCategory(text);
    const topScore = matches[0]?.score ?? 0;

    // «gift cards», «juegos»…: se muestra directamente esa categoría.
    if (category && category.score >= 0.85 && topScore < 0.85) {
      resolveCategory(category.family);
      return;
    }

    if (matches.length > 0) {
      const extra: ChatOption[] =
        category && category.score >= 0.85
          ? [{ id: `cat:${category.family}`, label: `Ver todos los ${CATEGORY_LABEL[category.family]}` }]
          : [];
      presentGames(
        matches.map((match) => match.game),
        topScore >= 0.85 ? 'Esto fue lo que encontré:' : '¿Quizás buscabas alguno de estos?',
        extra
      );
      return;
    }

    // Sin coincidencia clara: lo más cercano, o si no, lo más buscado.
    const closest = searchGames(text, pool, 0.45)
      .slice(0, 4)
      .map((match) => match.game);
    const popular = (catalog.data?.games ?? [])
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .slice(0, 4);
    const suggestions = closest.length > 0 ? closest : popular;

    setStep('games');
    gameList.current = { items: suggestions, shown: suggestions.length };
    botSay([
      {
        text: 'No encontré ese producto, pero aquí tienes lo más buscado:',
        options: gameCards(suggestions),
        optionsVariant: 'games',
        actions: CATEGORY_OPTIONS,
      },
    ]);
  };

  const resolvePackages = (selected: Game) => {
    const data = gameCatalog.data;
    if (gameCatalog.error || !data) {
      botSay([
        {
          text: 'No pude cargar los paquetes de ese juego. Inténtalo de nuevo en un momento.',
          actions: [{ id: 'back:games', label: '⬅️ Cambiar de juego' }, MENU_ACTION],
        },
      ]);
      setStep('games');
      return;
    }

    const { automatic, manual } = groupProducts(data.products);
    const allItems = [...automatic, ...manual];
    const available = allItems.filter((item) => !isProductOutOfStock(item));
    const soldOut = allItems.filter((item) => isProductOutOfStock(item));
    const isService = isManualServiceFamily(selected.providerFamily);

    if (available.length === 0) {
      const alternatives = buildPool()
        .filter(
          (item) =>
            item.id !== selected.id &&
            (item.providerFamily ?? 'topup') === (selected.providerFamily ?? 'topup')
        )
        .slice(0, 4);
      if (alternatives.length > 0) {
        presentGames(
          alternatives,
          `${selected.name} está AGOTADO en este momento. Aquí tienes otras alternativas disponibles:`,
          [MENU_ACTION]
        );
      } else {
        botSay([
          {
            text: `${selected.name} está AGOTADO por ahora.`,
            actions: [
              { id: 'back:games', label: isService ? '⬅️ Cambiar servicio' : '⬅️ Cambiar de juego' },
              MENU_ACTION,
            ],
          },
        ]);
        setStep('games');
      }
      return;
    }

    const items = [...available, ...soldOut];
    productList.current = { items, shown: 0 };
    const intro =
      selected.id === 'ia-muse'
        ? 'Elegiste Muse IA (1B de tokens · cuenta privada a tu correo · funciona en Venezuela sin VPN). Elige tu plan:'
        : isService
          ? `Elegiste ${selected.name}. ¿Qué plan o paquete prefieres?`
          : `Elegiste ${selected.name}. ¿Qué monto quieres recargar?`;
    showProductPage(intro, selected);
  };

  useEffect(() => {
    if (!pending) return;

    if (pending.kind === 'category') {
      if (!ready[pending.family]) return;
      setPending(null);
      resolveCategory(pending.family);
      return;
    }

    if (pending.kind === 'search') {
      if (!FAMILIES.every((family) => ready[family])) return;
      setPending(null);
      resolveSearch(pending.text);
      return;
    }

    // packages
    if (!game || gameCatalog.isLoading) return;
    if (!gameCatalog.error && gameCatalog.data?.game.id !== game.id) return;
    setPending(null);
    resolvePackages(game);
    // Las funciones de resolución leen el estado de este mismo render; sólo
    // deben volver a evaluarse cuando cambian los datos de los que esperan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, readyKey, game, gameCatalog.isLoading, gameCatalog.data, gameCatalog.error]);

  // ---------------------------------------------------------------------------
  // API pública del hook
  // ---------------------------------------------------------------------------

  const dualConfig = useDualBotConfig();
  const chatbotConfig = dualConfig.chatbot;

  /** Arranca la conversación una sola vez. */
  const start = () => {
    if (started.current) return;
    started.current = true;
    setStep('welcome');
    botSay([{ text: chatbotConfig.welcomeMessage }], () =>
      askCategory()
    );
  };

  const startPending = (next: Pending) => {
    setIsTyping(true);
    setPending(next);
  };

  const selectOption = (optionId: string) => {
    if (isTyping || pending) return;
    const [kind, value = ''] = optionId.split(/:(.*)/s);
    const pool = buildPool();

    if (optionId === 'menu') {
      askCategory();
      return;
    }

    if (kind === 'cat' && FAMILIES.includes(value as ChatFamily)) {
      const family = value as ChatFamily;
      push({ from: 'user', text: CATEGORY_OPTIONS.find((item) => item.id === optionId)?.label ?? family });
      setEnabledFamilies((current) => (current.includes(family) ? current : [...current, family]));
      startPending({ kind: 'category', family });
      return;
    }

    if (kind === 'cat' && value === 'wallet') {
      push({ from: 'user', text: '💰 RefillCoins' });
      askWalletAmount();
      return;
    }

    if (kind === 'wallet_amount') {
      const parsed = parseFloat(value);
      push({ from: 'user', text: `$${parsed} USD` });
      setWalletAmount(parsed);
      finishWalletTopup(parsed);
      return;
    }

    if (kind === 'more') {
      if (value === 'games') showGamePage('Aquí tienes más opciones:');
      if (value === 'packages') showProductPage('Más montos disponibles:');
      return;
    }

    if (kind === 'back') {
      if (gameList.current.items.length > 0) {
        gameList.current.shown = 0;
        showGamePage('Elige otro juego:');
      } else {
        askCategory();
      }
      return;
    }

    if (kind === 'game') {
      const chosen = pool.find((item) => item.id === value);
      if (!chosen) return;
      push({ from: 'user', text: chosen.name });
      setGame(chosen);
      setProduct(null);
      startPending({ kind: 'packages' });
      return;
    }

    if (kind === 'pkg' && game) {
      const chosen = productList.current.items.find((item) => item.id === value);
      if (!chosen) return;
      if (isProductOutOfStock(chosen)) {
        botSay([
          {
            text: `${chosen.name} está AGOTADO ahora mismo. Elige otro plan disponible.`,
            actions: [{ id: 'back:games', label: '⬅️ Ver otras opciones' }, MENU_ACTION],
          },
        ]);
        return;
      }
      push({ from: 'user', text: chosen.name });
      setProduct(chosen);
      setFieldValues({});
      setFieldIndex(0);

      const fields = fieldsForSelection(game, chosen);
      if (fields.length === 0) {
        verifyPlayerAndFinish(game, chosen, {});
      } else {
        askField(game, chosen, 0, `Perfecto, ${chosen.name}. `);
      }
      return;
    }

    if (kind === 'edit') {
      if (value === 'id' && game && product) {
        const isEmail = product.requiresDeliveryEmail === true;
        push({ from: 'user', text: isEmail ? 'Cambiar correo' : 'Cambiar ID' });
        setFieldValues({});
        setFieldIndex(0);
        askField(game, product, 0, 'Empecemos de nuevo. ');
      } else if (value === 'pkg' && game) {
        push({ from: 'user', text: 'Cambiar paquete' });
        setProduct(null);
        startPending({ kind: 'packages' });
      } else if (value === 'wallet_amount') {
        push({ from: 'user', text: 'Cambiar monto' });
        setWalletAmount(null);
        askWalletAmount('Escribe o elige el nuevo monto que deseas recargar:');
      }
      return;
    }

    if (kind === 'coupon') {
      if (value === 'ask') {
        push({ from: 'user', text: 'Código de descuento' });
        if (!user) {
          askAuth('Para aplicar un código de descuento necesitas iniciar sesión.');
          return;
        }
        setStep('coupon');
        botSay([
          {
            text: 'Escribe tu código de descuento:',
            actions: [{ id: 'coupon:cancel', label: '⬅️ Volver al resumen' }],
          },
        ]);
      } else if (value === 'clear') {
        push({ from: 'user', text: 'Quitar código' });
        couponRef.current = '';
        resummary();
      } else if (value === 'cancel') {
        push({ from: 'user', text: 'Volver al resumen' });
        resummary();
      }
      return;
    }

    if (kind === 'wallet' && value === 'toggle') {
      push({ from: 'user', text: walletRef.current ? 'No usar mis RefillCoins' : 'Usar mis RefillCoins' });
      walletRef.current = !walletRef.current;
      resummary();
      return;
    }

    if (kind === 'pay') {
      push({ from: 'user', text: 'Continuar al pago' });
      continueToPayment(Boolean(user));
      return;
    }

    if (kind === 'auth' && value === 'google') {
      push({ from: 'user', text: 'Continuar con Google' });
      signInWithGoogle();
      return;
    }

    if (kind === 'auth' && (value === 'login' || value === 'credentials')) {
      push({ from: 'user', text: 'Entrar con correo o teléfono' });
      setAuthModalOpen(true);
      return;
    }

    if (kind === 'method') {
      push({ from: 'user', text: methodLabel(value as ChatPaymentMethod) });
      createOrderFor(value as ChatPaymentMethod);
      return;
    }

    if (kind === 'cancel' && value === 'order') {
      push({ from: 'user', text: 'Cancelar orden' });
      if (orderData?.order.id) cancelOrder.mutate(orderData.order.id);
      askCategory('Orden cancelada. ¿Qué quieres recargar?');
      return;
    }

    if (kind === 'retry' && value === 'ref') {
      push({ from: 'user', text: 'Reintentar referencia' });
      if (orderData?.payment) askReference(orderData.payment);
      return;
    }

    if (kind === 'wa') {
      push({ from: 'user', text: 'Abrir WhatsApp' });
      const current = liveOrder ?? finalOrder;
      const targetUrl = (current?.status === 'awaiting_manual' && current.whatsappUrl)
        ? current.whatsappUrl
        : config?.supportUrl;
      if (targetUrl) {
        openWhatsapp(targetUrl);
      }
      return;
    }

    if (kind === 'tg') {
      push({ from: 'user', text: 'Abrir Telegram' });
      const current = liveOrder ?? finalOrder;
      if (current?.code) {
        const isManual = current.status === 'awaiting_manual';
        window.open(buildTelegramOrderUrl(current.code, isManual, config), '_blank', 'noopener,noreferrer');
      } else {
        window.open(buildTelegramSupportUrl(config), '_blank', 'noopener,noreferrer');
      }
      return;
    }

    if (kind === 'support') {
      push({ from: 'user', text: 'Hablar con soporte' });
      const mode = config?.supportChannelMode ?? 'both';
      if (mode === 'telegram') {
        const current = liveOrder ?? finalOrder;
        if (current?.code) {
          window.open(buildTelegramOrderUrl(current.code, false, config), '_blank', 'noopener,noreferrer');
        } else {
          window.open(buildTelegramSupportUrl(config), '_blank', 'noopener,noreferrer');
        }
      } else if (config?.supportUrl) {
        openWhatsapp(config.supportUrl);
      }
      return;
    }
  };

  const sendText = (raw: string) => {
    const text = raw.trim();
    if (!text || isTyping || pending || step === 'welcome') return;

    if (step === 'coupon') {
      push({ from: 'user', text });
      couponRef.current = text.toUpperCase().replace(/\s+/g, '').slice(0, 24);
      resummary();
      return;
    }

    if (step === 'phone') {
      push({ from: 'user', text });
      if (!PHONE_PATTERN.test(text)) {
        botSay([{ text: 'Ese número no parece válido. Usa el formato 0412-1234567.', actions: [MENU_ACTION] }]);
        return;
      }
      setContactPhone(text);
      goToMethodOrPay();
      return;
    }

    if (step === 'wallet_amount') {
      push({ from: 'user', text });
      
      const raw = text.toLowerCase().trim().replace('$', '');
      const rate = config?.rate ?? 1;
      let parsedUsd = null;

      if (raw.includes('bs') || raw.includes('ves')) {
        const numericStr = raw.replace(/[^0-9.,]/g, '').replace(',', '.');
        const bs = parseFloat(numericStr);
        if (!isNaN(bs) && bs > 0) {
          parsedUsd = Math.round((bs / rate) * 100) / 100;
        }
      } else {
        const numericStr = raw.replace(/[^0-9.,]/g, '').replace(',', '.');
        const usd = parseFloat(numericStr);
        if (!isNaN(usd) && usd > 0) {
          parsedUsd = Math.round(usd * 100) / 100;
        }
      }

      if (parsedUsd !== null && parsedUsd >= 1 && parsedUsd <= 100) {
        setWalletAmount(parsedUsd);
        finishWalletTopup(parsedUsd);
      } else {
        botSay([
          {
            text: 'Por favor indica un monto válido entre $1 y $100 USD (ej: 5 o 200 bs).',
            actions: [MENU_ACTION],
          },
        ]);
      }
      return;
    }

    if (step === 'reference') {
      submitReference(text);
      return;
    }

    // Respuesta a un campo del juego o correo de entrega.
    if (step === 'fields' && game && product) {
      const fields = fieldsForSelection(game, product);
      const field = fields[fieldIndex];
      if (!field) return;

      const masked = field.sensitive || field.type === 'password';
      push({ from: 'user', text: masked ? '•'.repeat(Math.min(text.length, 12)) : text });

      const skipped = !field.required && normalizeSkip(text);
      const answer = normalizeFieldValue(field, text);
      if (!skipped && !fieldsAreValid([field], { [field.key]: answer })) {
        botSay([
          {
            text: `${field.help || `El valor de «${field.label}» no es válido.`} Inténtalo de nuevo.`,
            actions: [MENU_ACTION],
          },
        ]);
        return;
      }

      const values = skipped ? fieldValues : { ...fieldValues, [field.key]: answer };
      setFieldValues(values);

      if (fieldIndex + 1 < fields.length) {
        setFieldIndex(fieldIndex + 1);
        askField(game, product, fieldIndex + 1);
      } else {
        verifyPlayerAndFinish(game, product, values);
      }
      return;
    }

    // En cualquier otro paso, el texto es una búsqueda.
    push({ from: 'user', text });
    setEnabledFamilies([...FAMILIES]);
    startPending({ kind: 'search', text });
  };

  const reset = () => {
    clearTimers();
    setIsTyping(false);
    setPending(null);
    setMessages([]);
    setGame(null);
    setProduct(null);
    setFieldIndex(0);
    setFieldValues({});
    setOrderData(null);
    setFinalOrder(null);
    setContactPhone('');
    setAuthModalOpen(false);
    setAttempts(0);
    couponRef.current = '';
    clearCreatorCode();
    walletRef.current = false;
    previewRef.current = null;
    lastAnnounced.current = null;
    gameList.current = { items: [], shown: 0 };
    productList.current = { items: [], shown: 0 };
    nextId.current = 1;
    started.current = false;
    start();
  };

  // Limpia los temporizadores pendientes al desmontar.
  useEffect(() => clearTimers, [clearTimers]);

  const currentField =
    step === 'fields' && game && product ? fieldsForSelection(game, product)[fieldIndex] : undefined;

  return {
    messages,
    step,
    isTyping: isTyping || pending !== null || busy,
    busy,
    attempts,
    game,
    product,
    fieldValues,
    /** Se puede escribir en cualquier momento salvo mientras el bot responde. */
    canType: step !== 'welcome' && !isTyping && pending === null && !busy,
    inputPlaceholder: currentField
      ? `Escribe tu ${currentField.label}…`
      : step === 'reference'
        ? 'Ingresa tu referencia aquí…'
        : step === 'phone'
          ? 'Ej: 0412-1234567'
          : 'Escribe un juego, streaming o IA (ej: Free Fire, Netflix, Muse)…',
    inputType: currentField?.type === 'password' ? ('password' as const) : ('text' as const),
    inputMode:
      currentField?.type === 'number' || step === 'reference'
        ? ('numeric' as const)
        : currentField?.type === 'email'
          ? ('email' as const)
          : step === 'phone'
            ? ('tel' as const)
            : ('text' as const),
    start,
    reset,
    selectOption,
    sendText,
    authModalOpen,
    setAuthModalOpen,
  };
}

/** «no», «omitir», «-»: el cliente quiere saltarse un campo opcional. */
function normalizeSkip(text: string): boolean {
  return ['no', 'omitir', 'saltar', '-'].includes(text.trim().toLowerCase());
}





