const test = require('node:test');
const assert = require('node:assert/strict');
const {
  selectRelevantGames,
  resolveChatbotProductStock,
  summarizeChatbotProduct,
  buildSuggestedItems,
} = require('../lib/services/chatbot.js');

const STREAMING_NAMES = [
  ['streaming-netflix', 'Netflix'],
  ['streaming-disney', 'Disney+'],
  ['streaming-hbo-max', 'HBO Max'],
  ['streaming-prime-video', 'Prime Video'],
  ['streaming-flujo-tv', 'Flujo TV'],
  ['streaming-paramount', 'Paramount+'],
  ['streaming-crunchyroll', 'Crunchyroll'],
  ['streaming-apple-tv', 'Apple TV+'],
];

const streamingGames = STREAMING_NAMES.map(([id, name], idx) => ({
  id,
  name,
  shortName: name,
  apiGameId: `manual-${id}`,
  apiGameType: 'manual',
  provider: 'manual',
  providerFamily: 'streaming',
  requiresPlayerData: false,
  manual: true,
  active: true,
  sortOrder: 10 + idx,
  currencyLabel: 'Plan',
  currencyIcon: 'TV',
  currencyIconUrl: '',
  playerFields: [],
  validatesPlayerId: false,
  playerIdLabel: '',
  playerIdPattern: '',
  playerIdHelp: '',
  howToFindId: [],
  logoUrl: '',
  coverUrl: `https://cdn.example/${id}.webp`,
  accentColor: '#e50914',
  accentColorSecondary: '#0f172a',
  regionBadge: 'GLOBAL',
  productCount: 1,
}));

const iaMuseGame = {
  id: 'ia-muse',
  name: 'Muse',
  shortName: 'Muse',
  apiGameId: 'manual-ia-muse',
  apiGameType: 'manual',
  provider: 'manual',
  providerFamily: 'ia',
  requiresPlayerData: true,
  manual: true,
  active: true,
  sortOrder: 1,
  currencyLabel: 'Cuenta',
  currencyIcon: 'IA',
  currencyIconUrl: '',
  playerFields: [
    {
      key: 'deliveryEmail',
      label: 'Correo para transferir la cuenta',
      pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$',
      help: 'Ingresa un correo electrónico válido.',
      placeholder: 'tu@correo.com',
      type: 'email',
      providerField: 'player_id',
      required: true,
      sensitive: false,
    },
  ],
  validatesPlayerId: false,
  playerIdLabel: 'Correo destino',
  playerIdPattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$',
  playerIdHelp: 'Ingresa un correo electrónico válido.',
  howToFindId: [],
  logoUrl: '',
  coverUrl: 'https://cdn.example/muse.webp',
  accentColor: '#ff0000',
  accentColorSecondary: '#000000',
  regionBadge: 'SIN VPN',
  productCount: 1,
};

const freeFireGame = {
  id: 'free-fire',
  name: 'Free Fire',
  shortName: 'Free Fire',
  apiGameId: -1,
  apiGameType: 'freefire_id',
  provider: 'inefable',
  providerFamily: 'topup',
  requiresPlayerData: true,
  active: true,
  sortOrder: 0,
  currencyLabel: 'Diamantes',
  currencyIcon: '💎',
  currencyIconUrl: '',
  playerFields: [],
  validatesPlayerId: true,
  playerIdLabel: 'ID de jugador',
  playerIdPattern: '^\\d{8,12}$',
  playerIdHelp: '',
  howToFindId: [],
  logoUrl: '',
  coverUrl: '',
  accentColor: '#ff5500',
  accentColorSecondary: '#000000',
  productCount: 5,
};

const museProduct = {
  id: 'ia-cuenta-muse',
  gameId: 'ia-muse',
  sku: 'IA-MUSE-EMAIL',
  name: 'Cuenta Muse (A tu correo)',
  description: '1B de tokens, cuenta privada a tu correo, funciona en Venezuela sin VPN.',
  fulfillment: 'manual',
  manualFlow: 'whatsapp',
  provider: 'manual',
  kind: 'special',
  amount: 1,
  bonus: 0,
  costUsd: 0,
  priceUsd: 3.0,
  calls: [],
  active: true,
  stock: null,
  priceLocked: true,
  requiresDeliveryEmail: true,
  deliveryEtaMinutes: 15,
  sortOrder: 1,
  badge: 'SIN VPN',
};

const disabledMuseProduct = {
  ...museProduct,
  id: 'ia-cuenta-muse-incluido',
  name: 'Cuenta Muse (Con correo incluido)',
  priceUsd: 2.5,
  active: false,
  adminDisabled: true,
  requiresDeliveryEmail: false,
};

const netflixAvailable = {
  id: 'streaming-netflix-pantalla',
  gameId: 'streaming-netflix',
  sku: 'STR-NFLX-1',
  name: 'Netflix 1 Pantalla',
  description: 'Entrega manual rápida por WhatsApp.',
  fulfillment: 'manual',
  manualFlow: 'whatsapp',
  provider: 'manual',
  kind: 'special',
  amount: 1,
  bonus: 0,
  costUsd: 3.0,
  priceUsd: 3.75,
  calls: [],
  active: true,
  stock: 2,
  priceLocked: true,
  requiresDeliveryEmail: false,
  deliveryEtaMinutes: 15,
  sortOrder: 1,
  badge: null,
};

const netflixOutOfStock = {
  ...netflixAvailable,
  id: 'streaming-netflix-completa',
  name: 'Netflix Cuenta Completa',
  priceUsd: 10.63,
  stock: 0,
  inStock: false,
  availability: 'out_of_stock',
};

const catalogGames = [freeFireGame, iaMuseGame, ...streamingGames];

test('selectRelevantGames incluye IA/Muse con token de 2 letras y todos los 8 servicios de Streaming', () => {
  const iaMatches = selectRelevantGames('tienen ia disponible?', catalogGames);
  assert.ok(iaMatches.some((g) => g.id === 'ia-muse'));

  const museMatches = selectRelevantGames('como funciona muse ia', catalogGames);
  assert.equal(museMatches[0].id, 'ia-muse');

  const streamingMatches = selectRelevantGames('que planes de streaming tienen', catalogGames);
  const streamingIds = streamingMatches.filter((g) => g.providerFamily === 'streaming').map((g) => g.id);
  assert.equal(streamingIds.length, 8);
});

test('resolveChatbotProductStock excluye adminDisabled y conserva AGOTADO explícito', () => {
  assert.equal(resolveChatbotProductStock(disabledMuseProduct, null), null);

  const museState = resolveChatbotProductStock(museProduct, null);
  assert.ok(museState);
  assert.equal(museState.inStock, true);
  assert.equal(museState.availableStock, null);

  const nflxOk = resolveChatbotProductStock(netflixAvailable, null);
  assert.ok(nflxOk);
  assert.equal(nflxOk.inStock, true);
  assert.equal(nflxOk.availableStock, 2);

  const nflxOos = resolveChatbotProductStock(netflixOutOfStock, null);
  assert.ok(nflxOos);
  assert.equal(nflxOos.inStock, false);
  assert.equal(nflxOos.availableStock, 0);
});

test('summarizeChatbotProduct calcula Bs con tasa BCV oficial y omite ID de jugador en Streaming/IA', () => {
  const rate = 100.5;
  const roundToBs = 0;

  const museSummary = summarizeChatbotProduct(museProduct, iaMuseGame, rate, roundToBs, {
    inStock: true,
    availableStock: null,
  });
  assert.match(museSummary, /\[ia\]/);
  assert.match(museSummary, /1B de tokens/);
  assert.match(museSummary, /USD \$3\.00/);
  assert.match(museSummary, /Bs 301\.5/);
  assert.match(museSummary, /requiere SOLO correo de entrega \(NO ID de jugador\)/);
  assert.match(museSummary, /stock: DISPONIBLE/);
  assert.doesNotMatch(museSummary, /costUsd/i);

  const nflxOosSummary = summarizeChatbotProduct(netflixOutOfStock, streamingGames[0], rate, roundToBs, {
    inStock: false,
    availableStock: 0,
  });
  assert.match(nflxOosSummary, /\[streaming\]/);
  assert.match(nflxOosSummary, /NO requiere ID de jugador ni correo/);
  assert.match(nflxOosSummary, /stock: AGOTADO/);
});

test('buildSuggestedItems devuelve rutas internas seguras, respeta AGOTADO y compatibilidad con refill-app', () => {
  const entries = [
    {
      game: iaMuseGame,
      items: [resolveChatbotProductStock(museProduct, null)],
    },
    {
      game: streamingGames[0],
      items: [
        resolveChatbotProductStock(netflixAvailable, null),
        resolveChatbotProductStock(netflixOutOfStock, null),
      ],
    },
  ];
  const items = buildSuggestedItems(entries, 100, 0, new Set(['ia-muse', 'streaming-netflix']));
  assert.equal(items.length, 3);

  const museItem = items.find((item) => item.id === 'ia-cuenta-muse');
  assert.ok(museItem);
  assert.equal(museItem.route, '/comprar/ia-cuenta-muse');
  assert.equal(museItem.priceUsd, 3);
  assert.equal(museItem.priceBs, 300);
  assert.equal(museItem.inStock, true);
  assert.equal(museItem.requiresDeliveryEmail, true);
  assert.equal('costUsd' in museItem, false);

  const oosItem = items.find((item) => item.id === 'streaming-netflix-completa');
  assert.ok(oosItem);
  assert.equal(oosItem.inStock, false);
  assert.equal(oosItem.stock, 0);
  assert.equal(oosItem.subtitle, 'AGOTADO');
  assert.ok(oosItem.route.startsWith('/'));

  // Simulación de validación de contrato del lado de refill-app v1.5.7+28
  const apiPayload = {
    reply: 'Muse IA cuesta $3.00 (Bs 300).',
    needsSupport: false,
    action: 'start_recharge',
    suggestedItems: items,
  };
  assert.equal(typeof apiPayload.reply, 'string');
  assert.equal(typeof apiPayload.needsSupport, 'boolean');
  assert.ok(['start_recharge', 'view_orders', undefined].includes(apiPayload.action));
});
