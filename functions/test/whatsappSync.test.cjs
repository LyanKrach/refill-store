const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock with FieldValue.increment & transaction support
// ---------------------------------------------------------------------------
const store = new Map();
let autoIdCounter = 0;
let txChain = Promise.resolve();

function isIncrementTransform(val) {
  return Boolean(
    val &&
      typeof val === 'object' &&
      typeof val.operand === 'number' &&
      !(val instanceof Timestamp)
  );
}

function clone(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) return new Timestamp(value.seconds, value.nanoseconds);
  if (isIncrementTransform(value)) return value;
  if (Array.isArray(value)) return value.map(clone);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = clone(v);
    }
    return out;
  }
  return value;
}

function deepMerge(target, source) {
  const out = clone(target || {});
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue;
    if (isIncrementTransform(value)) {
      const prev = typeof out[key] === 'number' ? out[key] : 0;
      out[key] = Math.round((prev + value.operand) * 10000) / 10000;
    } else if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(value instanceof Timestamp) &&
      typeof value.toMillis !== 'function' &&
      out[key] &&
      typeof out[key] === 'object' &&
      !Array.isArray(out[key]) &&
      !(out[key] instanceof Timestamp)
    ) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = clone(value);
    }
  }
  return out;
}

function getByPath(obj, fieldPath) {
  return fieldPath.split('.').reduce((acc, part) => (acc ? acc[part] : undefined), obj);
}

function toComparable(val) {
  if (val && typeof val.toMillis === 'function') return val.toMillis();
  return val;
}

function makeSnap(docPath) {
  const id = docPath.split('/').pop();
  const exists = store.has(docPath);
  const raw = exists ? clone(store.get(docPath)) : undefined;
  return {
    id,
    exists,
    data: () => (exists ? clone(raw) : undefined),
    get: (field) => (exists ? getByPath(raw, field) : undefined),
  };
}

function makeDocRef(docPath) {
  const id = docPath.split('/').pop();
  return {
    id,
    path: docPath,
    firestore: mockDb,
    collection: (subName) => makeCollectionRef(`${docPath}/${subName}`),
    get: async () => makeSnap(docPath),
    set: async (data, options) => {
      if (options && options.merge) {
        store.set(docPath, deepMerge(store.get(docPath), data));
      } else {
        store.set(docPath, deepMerge({}, data));
      }
    },
    update: async (data) => {
      const current = clone(store.get(docPath) || {});
      for (const [k, v] of Object.entries(data)) {
        if (k.includes('.')) {
          const parts = k.split('.');
          let cursor = current;
          for (let i = 0; i < parts.length - 1; i += 1) {
            cursor[parts[i]] = clone(cursor[parts[i]] || {});
            cursor = cursor[parts[i]];
          }
          const leaf = parts[parts.length - 1];
          cursor[leaf] = isIncrementTransform(v)
            ? Math.round(((Number(cursor[leaf]) || 0) + v.operand) * 10000) / 10000
            : clone(v);
        } else {
          current[k] = isIncrementTransform(v)
            ? Math.round(((Number(current[k]) || 0) + v.operand) * 10000) / 10000
            : clone(v);
        }
      }
      store.set(docPath, current);
    },
    delete: async () => {
      store.delete(docPath);
    },
  };
}

function makeQuery(colPath, filters = [], limitCount = null) {
  return {
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }], limitCount),
    orderBy: () => makeQuery(colPath, filters, limitCount),
    limit: (n) => makeQuery(colPath, filters, n),
    select: () => makeQuery(colPath, filters, limitCount),
    get: async () => {
      const prefix = `${colPath}/`;
      const docs = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (rest.includes('/')) continue;
        const matches = filters.every(({ field, op, value }) => {
          const docVal = getByPath(v, field);
          if (op === '==') return toComparable(docVal) === toComparable(value);
          if (op === 'in') return Array.isArray(value) && value.includes(docVal);
          return false;
        });
        if (matches) {
          docs.push({
            id: rest,
            exists: true,
            data: () => clone(v),
            get: (f) => getByPath(v, f),
          });
        }
      }
      const sliced = limitCount !== null ? docs.slice(0, limitCount) : docs;
      return {
        empty: sliced.length === 0,
        size: sliced.length,
        docs: sliced,
      };
    },
  };
}

function makeCollectionRef(colPath) {
  const baseQuery = makeQuery(colPath);
  return {
    ...baseQuery,
    firestore: mockDb,
    doc: (id) => {
      const docId = id || `auto_${++autoIdCounter}`;
      return makeDocRef(`${colPath}/${docId}`);
    },
    add: async (data) => {
      const ref = makeDocRef(`${colPath}/auto_${++autoIdCounter}`);
      await ref.set(data);
      return ref;
    },
  };
}

const mockDb = {
  collection: (name) => makeCollectionRef(name),
  runTransaction: (fn) => {
    const run = txChain.then(async () => {
      let hasWritten = false;
      const stagedWrites = [];
      const tx = {
        get: async (ref) => {
          if (hasWritten) {
            throw new Error('Firestore transactions require all reads before writes.');
          }
          return makeSnap(ref.path);
        },
        set: (ref, data, options) => {
          hasWritten = true;
          stagedWrites.push(() => ref.set(data, options));
        },
        update: (ref, data) => {
          hasWritten = true;
          stagedWrites.push(() => ref.update(data));
        },
      };
      const result = await fn(tx);
      for (const apply of stagedWrites) {
        await apply();
      }
      return result;
    });
    txChain = run.catch(() => {});
    return run;
  },
};

const firebaseModulePath = path.resolve(__dirname, '../lib/config/firebase.js');
require.cache[firebaseModulePath] = {
  id: firebaseModulePath,
  filename: firebaseModulePath,
  loaded: true,
  exports: {
    db: mockDb,
    auth: { verifyIdToken: async () => ({ uid: 'u1' }) },
    COLLECTIONS: {
      games: 'games',
      products: 'products',
      orders: 'orders',
      users: 'users',
      coupons: 'coupons',
      config: 'config',
      auditLogs: 'auditLogs',
      tickets: 'tickets',
      paymentRefs: 'paymentRefs',
      rateHistory: 'rateHistory',
      rateLimits: 'rateLimits',
      stats: 'stats',
      adminAlerts: 'adminAlerts',
      creators: 'creators',
      creatorCodes: 'creatorCodes',
      modals: 'modals',
      providerOrders: 'providerOrders',
      sessions: 'sessions',
    },
    CONFIG_DOC_ID: 'app',
    games: () => mockDb.collection('games'),
    products: () => mockDb.collection('products'),
    orders: () => mockDb.collection('orders'),
    users: () => mockDb.collection('users'),
    coupons: () => mockDb.collection('coupons'),
    auditLogs: () => mockDb.collection('auditLogs'),
    tickets: () => mockDb.collection('tickets'),
    paymentRefs: () => mockDb.collection('paymentRefs'),
    rateHistory: () => mockDb.collection('rateHistory'),
    rateLimits: () => mockDb.collection('rateLimits'),
    adminAlerts: () => mockDb.collection('adminAlerts'),
    creators: () => mockDb.collection('creators'),
    creatorCodes: () => mockDb.collection('creatorCodes'),
    modals: () => mockDb.collection('modals'),
    providerOrders: () => mockDb.collection('providerOrders'),
    sessions: () => mockDb.collection('sessions'),
    configDoc: () => mockDb.collection('config').doc('app'),
    privateChatbotConfigDoc: () => mockDb.collection('privateConfig').doc('chatbot'),
    privateWhatsappSyncConfigDoc: () => mockDb.collection('privateConfig').doc('whatsappSync'),
    dailyStats: () => mockDb.collection('stats').doc('daily').collection('days'),
    now: () => Timestamp.now(),
    timestampFromDate: (d) => Timestamp.fromDate(d),
    minutesFromNow: (m) => Timestamp.fromMillis(Date.now() + m * 60_000),
    Timestamp,
  },
};

const settingsPath = path.resolve(__dirname, '../lib/services/settings.js');
require.cache[settingsPath] = {
  id: settingsPath,
  filename: settingsPath,
  loaded: true,
  exports: {
    getConfig: async () => ({
      tiers: [
        { tier: 'hierro', label: 'Hierro', minSpentUsd: 0, discountPercent: 0, profile: 'Inicial' },
        { tier: 'bronce', label: 'Bronce', minSpentUsd: 10, discountPercent: 1, profile: 'Bronce' },
        { tier: 'plata', label: 'Plata', minSpentUsd: 35, discountPercent: 2, profile: 'Plata' },
        { tier: 'oro', label: 'Oro', minSpentUsd: 100, discountPercent: 3, profile: 'Oro' },
        { tier: 'platino', label: 'Platino', minSpentUsd: 250, discountPercent: 4, profile: 'VIP' },
        { tier: 'esmeralda', label: 'Esmeralda', minSpentUsd: 400, discountPercent: 4.5, profile: 'Élite' },
        { tier: 'rubi', label: 'Rubí', minSpentUsd: 700, discountPercent: 4.8, profile: 'Pro' },
        { tier: 'diamante', label: 'Diamante', minSpentUsd: 1000, discountPercent: 5, profile: 'Partner' },
      ],
    }),
  },
};

process.env.SYNC_SECRET_KEY = 'super-secret-sync-key-2026';

const {
  normalizeWhatsappPhone,
  syncWhatsappOrder,
  verifySyncSecret,
} = require('../lib/services/whatsappSync.js');
const { createApp } = require('../lib/app.js');

test('1) normalizeWhatsappPhone estandariza JID @s.whatsapp.net y números locales 04xx a +584xx', () => {
  const fromJid = normalizeWhatsappPhone('584141234567@s.whatsapp.net');
  assert.equal(fromJid.e164, '+584141234567');
  assert.equal(fromJid.local, '04141234567');

  const fromLocal = normalizeWhatsappPhone('0424-9876543');
  assert.equal(fromLocal.e164, '+584249876543');
  assert.equal(fromLocal.local, '04249876543');
});

test('2) verifySyncSecret rechaza secreto ausente o incorrecto y acepta SYNC_SECRET_KEY exacta', async () => {
  await assert.rejects(() => verifySyncSecret(undefined), { status: 401 });
  await assert.rejects(() => verifySyncSecret('wrong-secret'), { status: 401 });
  await assert.doesNotReject(() => verifySyncSecret('super-secret-sync-key-2026'));
});

test('3) syncWhatsappOrder vincula usuario Web por teléfono, incrementa gasto acumulado atómicamente, sube membresía y es idempotente', async () => {
  store.clear();

  await mockDb.collection('users').doc('web-user-99').set({
    email: 'gamer@refill.store',
    displayName: 'Gamer Pro',
    phone: '04141234567',
    tier: 'hierro',
    points: 40,
    stats: {
      totalOrders: 1,
      completedOrders: 1,
      totalSpentUsd: 6.0,
      lastOrderAt: null,
    },
  });

  const payload = {
    referencia: '99887766',
    canal: 'WHATSAPP',
    clienteContacto: '584141234567@s.whatsapp.net',
    juego: 'Free Fire',
    paqueteNombre: '830 + 83 Diamantes',
    productIds: [3, 2],
    playerId: '3363122817',
    montoBs: 6950,
    tasaBcv: 956.04,
    montoUsd: 7.27,
    costoProveedorUsd: 5.705,
    gananciaNetaUsd: 1.565,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
    subOrdenes: [
      {
        product_id: 3,
        exito: true,
        order_id: 5001,
        status: 'exitosa',
        error: null,
        timestamp: new Date().toISOString(),
      },
      {
        product_id: 2,
        exito: true,
        order_id: 5002,
        status: 'exitosa',
        error: null,
        timestamp: new Date().toISOString(),
      },
    ],
  };

  const first = await syncWhatsappOrder(payload);
  assert.equal(first.orderId, 'wa_99887766');
  assert.equal(first.matchedUserId, 'web-user-99');
  assert.equal(first.metricsAccountedNow, true);
  assert.equal(first.newTier, 'bronce'); // 6.0 + 7.27 = 13.27 >= 10 (Bronce)

  // Llamada repetida (ej. webhook + escritura directa compartida) NO duplica gasto ni órdenes
  const second = await syncWhatsappOrder(payload);
  assert.equal(second.metricsAccountedNow, false);

  const userSnap = await mockDb.collection('users').doc('web-user-99').get();
  const userData = userSnap.data();
  assert.equal(userData.stats.totalSpentUsd, 13.27);
  assert.equal(userData.stats.completedOrders, 2);
  assert.equal(userData.tier, 'bronce');

  const orderSnap = await mockDb.collection('orders').doc('wa_99887766').get();
  const orderData = orderSnap.data();
  assert.equal(orderData.origen, 'WHATSAPP');
  assert.equal(orderData.canal, 'WHATSAPP');
  assert.equal(orderData.uid, 'web-user-99');
  assert.equal(orderData.status, 'completed');
  assert.equal(orderData.estado, 'COMPLETADO');
  assert.equal(orderData.subOrdenes.length, 2);
});

test('4) Endpoint HTTP POST /api/orders/sync-whatsapp valida x-api-secret y NO vincula por playerId histórico (C-2)', async () => {
  store.clear();

  await mockDb.collection('users').doc('user-by-playerid').set({
    email: 'ffplayer@refill.store',
    displayName: 'FF Player',
    phone: null,
    tier: 'plata',
    points: 350,
    stats: {
      totalOrders: 5,
      completedOrders: 5,
      totalSpentUsd: 96.0,
      lastOrderAt: null,
    },
  });

  // Orden histórica en la Web con el mismo playerId
  await mockDb.collection('orders').doc('hist-ord-1').set({
    uid: 'user-by-playerid',
    playerId: '777888999',
    status: 'completed',
  });

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // Sin x-api-secret -> 401
    const unauthRes = await fetch(`http://127.0.0.1:${port}/api/orders/sync-whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ referencia: '11223344' }),
    });
    assert.equal(unauthRes.status, 401);

    // Con x-api-secret válido pero sin coincidencia de teléfono -> NO vincula por playerId público (C-2)
    const okRes = await fetch(`http://127.0.0.1:${port}/api/orders/sync-whatsapp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-secret': 'super-secret-sync-key-2026',
      },
      body: JSON.stringify({
        referencia: '44556677',
        canal: 'WHATSAPP',
        clienteContacto: '584120001122@s.whatsapp.net',
        juego: 'Free Fire',
        paqueteNombre: '520 Diamantes',
        productIds: [3],
        playerId: '777888999',
        montoBs: 5258.22,
        tasaBcv: 956.04,
        montoUsd: 5.5,
        costoProveedorUsd: 4.306,
        gananciaNetaUsd: 1.194,
        tipoDespacho: 'AUTOMATICO',
        estado: 'COMPLETADO',
      }),
    });

    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.matchedUserId, null);

    const untouchedUser = (await mockDb.collection('users').doc('user-by-playerid').get()).data();
    assert.equal(untouchedUser.stats.totalSpentUsd, 96.0);
    assert.equal(untouchedUser.tier, 'plata');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('5) No fabrica despacho exitoso falso si una orden fallida se completa manualmente, preservando el error real', async () => {
  store.clear();

  const failPayload = {
    referencia: '11002233',
    canal: 'WHATSAPP',
    clienteContacto: '584145550000@s.whatsapp.net',
    juego: 'Free Fire',
    paqueteNombre: '100 + 10 Diamantes',
    productIds: [6],
    playerId: '9988776655',
    montoBs: 901.76,
    tasaBcv: 969.64,
    montoUsd: 0.93,
    tipoDespacho: 'AUTOMATICO',
    estado: 'REVISION_MANUAL',
    subOrdenes: [
      {
        product_id: 6,
        package_id: 6,
        exito: false,
        order_id: null,
        status: 'fallida',
        error: 'Paquete 6 no encontrado o inactivo',
        httpStatus: 404,
        timestamp: new Date().toISOString(),
      },
    ],
  };

  await syncWhatsappOrder(failPayload);

  const initialOrder = (await mockDb.collection('orders').doc('wa_11002233').get()).data();
  assert.equal(initialOrder.status, 'in_review');
  assert.equal(initialOrder.dispatch.calls.length, 1);
  assert.equal(initialOrder.dispatch.calls[0].status, 'error');
  assert.equal(initialOrder.dispatch.calls[0].httpStatus, 404);
  assert.equal(initialOrder.dispatch.calls[0].completedAt, null);

  const completedPayload = {
    referencia: '11002233',
    canal: 'WHATSAPP',
    clienteContacto: '584145550000@s.whatsapp.net',
    juego: 'Free Fire',
    paqueteNombre: '100 + 10 Diamantes',
    productIds: [6],
    playerId: '9988776655',
    montoBs: 901.76,
    tasaBcv: 969.64,
    montoUsd: 0.93,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
    subOrdenes: [],
  };

  await syncWhatsappOrder(completedPayload);

  const updatedOrder = (await mockDb.collection('orders').doc('wa_11002233').get()).data();
  assert.equal(updatedOrder.status, 'completed');
  assert.equal(updatedOrder.estado, 'COMPLETADO');
  assert.equal(updatedOrder.dispatch.calls.length, 1);
  assert.equal(updatedOrder.dispatch.calls[0].status, 'error');
  assert.equal(updatedOrder.dispatch.calls[0].httpStatus, 404);
  assert.equal(updatedOrder.dispatch.calls[0].error, 'Paquete 6 no encontrado o inactivo');
  assert.equal(updatedOrder.dispatch.completedAt, null);
});

test('6) Combos: si el paquete #1 falla y el bot solo envía 1 suborden, el paquete #2 se preserva como pending', async () => {
  store.clear();
  store.set('config/app', {
    tiers: [
      { tier: 'hierro', minSpentUsd: 0 },
      { tier: 'bronce', minSpentUsd: 50 },
    ],
  });

  const comboPayload = {
    referencia: '99881122',
    canal: 'WHATSAPP',
    clienteContacto: '584149991122@s.whatsapp.net',
    juego: 'Free Fire',
    paqueteNombre: '830+83💎',
    productIds: [5, 3],
    playerId: '3072202832',
    montoBs: 7030,
    tasaBcv: 969.64,
    montoUsd: 7.25,
    tipoDespacho: 'AUTOMATICO',
    estado: 'ENTREGA_PARCIAL_COMBO',
    subOrdenes: [
      {
        product_id: 5,
        package_id: 5,
        exito: false,
        order_id: null,
        status: 'fallida',
        error: 'Error HTTP 422 en Inefable',
        httpStatus: 422,
        timestamp: new Date().toISOString(),
      },
    ],
  };

  await syncWhatsappOrder(comboPayload);

  const orderDoc = (await mockDb.collection('orders').doc('wa_99881122').get()).data();
  assert.equal(orderDoc.status, 'in_review');
  assert.equal(orderDoc.provider, 'centralone');
  assert.equal(orderDoc.dispatch.calls.length, 2, 'Debe preservar las 2 llamadas del combo');
  assert.equal(orderDoc.dispatch.calls[0].packageId, '0cbc02a5-2e65-41d3-899e-917abd1a2dd1');
  assert.equal(orderDoc.dispatch.calls[0].provider, 'centralone');
  assert.equal(orderDoc.dispatch.calls[0].status, 'error');
  assert.equal(orderDoc.dispatch.calls[0].attempts, 1);
  assert.equal(orderDoc.dispatch.calls[1].packageId, 'bb0a8212-916e-4c9a-ad22-170fa9732734');
  assert.equal(orderDoc.dispatch.calls[1].provider, 'centralone');
  assert.equal(orderDoc.dispatch.calls[1].status, 'pending', 'El paquete 2 debe quedar como pending');
  assert.equal(orderDoc.dispatch.calls[1].attempts, 0);

  // Ahora si se sincroniza con el paquete 1 completado y subOrdenes con pendiente: true para el 2
  const reattemptPayload = {
    ...comboPayload,
    estado: 'ENTREGA_PARCIAL_COMBO',
    subOrdenes: [
      {
        product_id: 5,
        package_id: 5,
        exito: true,
        order_id: '74621',
        status: 'completada',
        error: null,
        httpStatus: 200,
        timestamp: new Date().toISOString(),
      },
      {
        product_id: 3,
        package_id: 3,
        exito: false,
        pendiente: true,
        intentos: 0,
        order_id: null,
        status: 'pendiente',
        error: 'Pendiente tras error en paquete anterior',
        httpStatus: null,
        timestamp: new Date().toISOString(),
      },
    ],
  };

  await syncWhatsappOrder(reattemptPayload);

  const updatedOrder = (await mockDb.collection('orders').doc('wa_99881122').get()).data();
  assert.equal(updatedOrder.dispatch.calls.length, 2);
  assert.equal(updatedOrder.dispatch.calls[0].status, 'success');
  assert.equal(updatedOrder.dispatch.calls[0].providerOrderId, '74621');
  assert.equal(updatedOrder.dispatch.calls[1].status, 'pending');
  assert.equal(updatedOrder.dispatch.calls[1].attempts, 0);
});

test('7) WhatsApp manual / zero-cost order asigna 20% ganancia neta fija y 80% costo proveedor (ej. Roblox 80 Robux)', async () => {
  store.clear();

  const robuxPayload = {
    referencia: '1989697542',
    code: 'WA-697542',
    canal: 'WHATSAPP',
    clienteContacto: '+584225155102',
    juego: 'Roblox',
    paqueteNombre: '80 Robux',
    playerId: 'the_snov',
    montoBs: 1218,
    tasaBcv: 974.4,
    montoUsd: 1.25,
    costoProveedorUsd: 0,
    tipoDespacho: 'MANUAL',
    estado: 'COMPLETADO',
    subOrdenes: [],
  };

  await syncWhatsappOrder(robuxPayload);

  const order = (await mockDb.collection('orders').doc('wa_1989697542').get()).data();
  assert.equal(order.status, 'completed');
  assert.equal(order.montoUsd, 1.25);
  assert.equal(order.gananciaNetaUsd, 0.25, 'Debe tener 20% de ganancia neta ($0.25)');
  assert.equal(order.costoProveedorUsd, 1.0, 'Debe tener 80% de costo ($1.00)');
  assert.equal(order.pricing.profitUsd, 0.25);
  assert.equal(order.pricing.costUsd, 1.0);
});

test('8) WhatsApp manual Roblox/TikTok usa costo de tabla oficial (no el 20% fijo)', async () => {
  const cases = [
    { ref: '2000000001', juego: 'Roblox', paquete: '80 Robux', montoUsd: 1.28, costo: 1.0, ganancia: 0.28 },
    { ref: '2000000002', juego: 'Roblox', paquete: '40 Robux', montoUsd: 0.73, costo: 0.5, ganancia: 0.23 },
    { ref: '2000000003', juego: 'Roblox', paquete: 'Plus 1000', montoUsd: 16.83, costo: 12.99, ganancia: 3.84 },
    { ref: '2000000004', juego: 'Roblox', paquete: 'Plus 500', montoUsd: 11.22, costo: 8.99, ganancia: 2.23 },
    { ref: '2000000005', juego: 'Roblox', paquete: 'Roblox Plus', montoUsd: 6.12, costo: 4.99, ganancia: 1.13 },
    { ref: '2000000006', juego: 'Tik Tok', paquete: '700 monedas', montoUsd: 9.61, costo: 7.28, ganancia: 2.33 },
    { ref: '2000000007', juego: 'Otro Juego', paquete: 'Paquete X', montoUsd: 10, costo: 8, ganancia: 2 },
  ];
  for (const c of cases) {
    store.clear();
    await syncWhatsappOrder({
      referencia: c.ref,
      code: 'WA-' + c.ref.slice(-6),
      canal: 'WHATSAPP',
      clienteContacto: '+584225155102',
      juego: c.juego,
      paqueteNombre: c.paquete,
      playerId: 'tester',
      montoBs: round2(c.montoUsd * 970),
      tasaBcv: 970,
      montoUsd: c.montoUsd,
      costoProveedorUsd: 0,
      tipoDespacho: 'MANUAL',
      estado: 'COMPLETADO',
      subOrdenes: [],
    });
    const order = (await mockDb.collection('orders').doc('wa_' + c.ref).get()).data();
    assert.equal(order.costoProveedorUsd, c.costo, c.paquete + ' costo');
    assert.equal(order.gananciaNetaUsd, c.ganancia, c.paquete + ' ganancia');
  }
});

test('9) Deduplicación por ceros a la izquierda: no duplica orders, paymentRefs ni bankLedger si ya existe wa_008356539220', async () => {
  store.clear();

  const existingOrderId = 'wa_008356539220';
  const accountKey = '0102-V32463319-04222003851';
  const existingLedgerId = `inflow_${accountKey}_008356539220`;

  await mockDb.collection('orders').doc(existingOrderId).set({
    code: 'WA-539220',
    uid: 'whatsapp:+584164138913',
    userId: null,
    referencia: '008356539220',
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    clienteContacto: '+584164138913',
    juego: 'Free Fire',
    paqueteNombre: '620+62💎',
    playerId: '11699395332',
    montoBs: 5673.62,
    tasaBcv: 1024.12,
    montoUsd: 5.54,
    costoProveedorUsd: 4.0125,
    gananciaNetaUsd: 1.5275,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
    status: 'completed',
    metricsAccounted: true,
    payment: {
      method: 'pagomovil_bdv',
      reference: '008356539220',
      paidBs: 5673.62,
      reportedAmountBs: 5673.62,
      partials: [],
      bankSnapshot: {
        code: '0102',
        name: 'Banco de Venezuela',
        idNumber: 'V32463319',
        phone: '04222003851',
      },
    },
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  await mockDb.collection('paymentRefs').doc('008356539220').set({
    reference: '008356539220',
    orderId: existingOrderId,
    orderCode: 'WA-539220',
    canal: 'WHATSAPP',
    createdAt: Timestamp.now(),
  });

  await mockDb.collection('bankLedger').doc(existingLedgerId).set({
    type: 'inflow',
    accountKey,
    reference: '008356539220',
    amountBs: 5673.62,
    source: 'whatsapp',
    orderId: 'cmp_1797119254276_k43wmt',
    createdAt: Timestamp.now(),
  });

  const basePayload = {
    referencia: '8356539220',
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    clienteContacto: '584164138913@s.whatsapp.net',
    juego: 'Free Fire',
    paqueteNombre: '620+62💎',
    playerId: '11699395332',
    montoBs: 5673.62,
    tasaBcv: 1024.12,
    montoUsd: 5.54,
    costoProveedorUsd: 4.0125,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
    subOrdenes: [],
    providerResponse: {
      data: {
        user_bank_payment: {
          id: 555001,
          bank_reference_id: '0008356539220',
        },
      },
    },
  };

  // A) Llega sync sin ceros a la izquierda y con code explícito
  const resWithCode = await syncWhatsappOrder({ ...basePayload, code: 'WA-539220' });
  assert.equal(resWithCode.orderId, existingOrderId);

  // B) Llega sync sin ceros a la izquierda y sin code en el payload
  const resWithoutCode = await syncWhatsappOrder(basePayload);
  assert.equal(resWithoutCode.orderId, existingOrderId);

  // C) Llega sync con ceros a la izquierda ("008356539220") y sin orderId
  const resWithLeadingZeros = await syncWhatsappOrder({
    ...basePayload,
    referencia: '008356539220',
  });
  assert.equal(resWithLeadingZeros.orderId, existingOrderId);

  // Verificaciones: sin duplicados en orders ni bankLedger. El candado se
  // guarda siempre también sin ceros y con los ids canónicos de Pabilo.
  assert.equal((await mockDb.collection('orders').doc('wa_8356539220').get()).exists, false);
  const cleanLock = await mockDb.collection('paymentRefs').doc('8356539220').get();
  assert.equal(cleanLock.exists, true);
  assert.equal(cleanLock.data().orderId, existingOrderId);
  const pabiloLock = await mockDb.collection('paymentRefs').doc('pabilo_id_555001').get();
  assert.equal(pabiloLock.exists, true);
  assert.equal(pabiloLock.data().orderId, existingOrderId);
  const bankRefLock = await mockDb.collection('paymentRefs').doc('bank_ref_8356539220').get();
  assert.equal(bankRefLock.exists, true);
  assert.equal(bankRefLock.data().orderId, existingOrderId);

  const allOrders = await mockDb.collection('orders').get();
  assert.equal(allOrders.size, 1, 'Solo debe existir 1 documento en orders');
  assert.equal(allOrders.docs[0].id, existingOrderId);
  assert.equal(allOrders.docs[0].data().referencia, '008356539220');
  assert.equal(allOrders.docs[0].data().payment.reference, '008356539220');

  const allLedger = await mockDb.collection('bankLedger').get();
  assert.equal(allLedger.size, 1, 'Solo debe existir 1 asiento en bankLedger');
  assert.equal(allLedger.docs[0].id, existingLedgerId);
});

test('10) REVISION_MANUAL persiste customerNote/adminNote, reserva paymentRefs, registra bankLedger 1 sola vez sin contabilizar completed ni duplicar al cerrar', async () => {
  store.clear();

  const uid = 'uid_user_revision';
  await mockDb.collection('users').doc(uid).set({
    uid,
    email: 'cliente.revision@example.com',
    displayName: 'Cliente Revision',
    phone: '+584168774600',
    points: 0,
    tier: 'bronce',
    stats: {
      totalOrders: 0,
      completedOrders: 0,
      totalSpentUsd: 0,
    },
  });

  const payloadRevision = {
    referencia: '000867367',
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    clienteContacto: '584168774600@s.whatsapp.net',
    clienteNombre: 'Cliente Revision',
    userId: uid,
    juego: 'Free Fire',
    paqueteNombre: '2180+218💎',
    playerId: '1234567890',
    montoBs: 23980,
    tasaBcv: 1000,
    montoUsd: 23.98,
    costoProveedorUsd: 12.36,
    tipoDespacho: 'AUTOMATICO',
    estado: 'REVISION_MANUAL',
    customerNote: 'Pago verificado en Pabilo — pausado por sobrepago >15% para revisión de asesor',
    adminNote: 'Ref 000867367 | Sobrepago > +15%: esperado 18.247,26 Bs, pagado 23.980,00 Bs',
    subOrdenes: [],
    providerResponse: {
      data: {
        user_bank_payment: {
          id: 998877,
          bank_reference_id: '000867367',
        },
      },
    },
  };

  const resRev = await syncWhatsappOrder(payloadRevision);
  assert.equal(resRev.status, 'in_review');

  const orderRev = (await mockDb.collection('orders').doc(resRev.orderId).get()).data();
  assert.equal(orderRev.status, 'in_review');
  assert.equal(orderRev.customerNote, payloadRevision.customerNote);
  assert.equal(orderRev.adminNote, payloadRevision.adminNote);
  assert.equal(Boolean(orderRev.metricsAccounted), false);

  // Candados reservados en paymentRefs
  const lockClean = await mockDb.collection('paymentRefs').doc('867367').get();
  assert.equal(lockClean.exists, true);
  assert.equal(lockClean.data().orderId, resRev.orderId);
  const lockPabilo = await mockDb.collection('paymentRefs').doc('pabilo_id_998877').get();
  assert.equal(lockPabilo.exists, true);
  const lockBankRef = await mockDb.collection('paymentRefs').doc('bank_ref_867367').get();
  assert.equal(lockBankRef.exists, true);

  // Movimiento registrado en bankLedger exactamente 1 vez
  const ledgerAfterRev = await mockDb.collection('bankLedger').get();
  assert.equal(ledgerAfterRev.size, 1);
  assert.equal(ledgerAfterRev.docs[0].data().amountBs, 23980);

  // NO se contabilizaron métricas ni puntos como completed
  const userAfterRev = (await mockDb.collection('users').doc(uid).get()).data();
  assert.equal(userAfterRev.stats.completedOrders, 0);
  assert.equal(userAfterRev.stats.totalSpentUsd, 0);
  assert.equal(userAfterRev.points, 0);

  // Sync posterior de cierre en COMPLETADO (sin reenviar notas): conserva notas previas y NO duplica bankLedger
  const resDone = await syncWhatsappOrder({
    referencia: '000867367',
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    clienteContacto: '584168774600@s.whatsapp.net',
    clienteNombre: 'Cliente Revision',
    userId: uid,
    juego: 'Free Fire',
    paqueteNombre: '2180+218💎 + 520+52💎',
    playerId: '1234567890',
    montoBs: 23980,
    tasaBcv: 1000,
    montoUsd: 23.98,
    costoProveedorUsd: 15.71,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
    subOrdenes: [],
  });
  assert.equal(resDone.orderId, resRev.orderId);
  assert.equal(resDone.status, 'completed');

  const orderDone = (await mockDb.collection('orders').doc(resRev.orderId).get()).data();
  assert.equal(orderDone.status, 'completed');
  assert.equal(orderDone.customerNote, payloadRevision.customerNote);
  assert.equal(orderDone.adminNote, payloadRevision.adminNote);

  const ledgerAfterDone = await mockDb.collection('bankLedger').get();
  assert.equal(ledgerAfterDone.size, 1, 'No debe duplicar el ingreso en bankLedger al cerrar');

  const userAfterDone = (await mockDb.collection('users').doc(uid).get()).data();
  assert.equal(userAfterDone.stats.completedOrders, 1);
  assert.equal(userAfterDone.stats.totalSpentUsd, 23.98);
  assert.ok(userAfterDone.points > 0);
});

test('combo multi-ID WA-043557: suma costo de las 2 unidades, corrige ganancia y preserva playerId por llamada', async () => {
  const uid = 'user-bs-multi-id';
  const pkgLuckyBag = '683db821-5740-4c6f-a7d2-f633df051852';

  // Caso A: payload nuevo con costUsd y playerId en cada llamada + costoProveedorUsd unitario erróneo (0.81)
  const res = await syncWhatsappOrder({
    referencia: '0000043557',
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    clienteContacto: '584169894605@s.whatsapp.net',
    clienteNombre: 'Angel Rojas',
    userId: uid,
    juego: 'Blood Strike',
    gameId: 'blood-strike',
    paqueteNombre: 'Bolsa de la suerte + Bolsa de la suerte',
    productIds: [pkgLuckyBag, pkgLuckyBag],
    playerId: '827608062492, 827612438819',
    montoBs: 2215,
    tasaBcv: 1034.65,
    montoUsd: 2.14,
    costoProveedorUsd: 0.81,
    tipoDespacho: 'AUTOMATICO',
    estado: 'REVISION_MANUAL',
    dispatchCalls: [
      {
        packageId: pkgLuckyBag,
        providerGameId: 'blood-strike',
        provider: 'centralone',
        index: 0,
        status: 'error',
        playerId: '827608062492',
        costUsd: 0.81,
        error: 'Invalid request',
        httpStatus: 400,
      },
      {
        packageId: pkgLuckyBag,
        providerGameId: 'blood-strike',
        provider: 'centralone',
        index: 1,
        status: 'pending',
        playerId: '827612438819',
        costUsd: 0.81,
      },
    ],
    subOrdenes: [
      {
        product_id: pkgLuckyBag,
        package_id: pkgLuckyBag,
        exito: false,
        order_id: null,
        status: 'failed',
        costo: 0.81,
        player_id: '827608062492',
        error: 'Invalid request',
        httpStatus: 400,
        timestamp: new Date().toISOString(),
      },
      {
        product_id: pkgLuckyBag,
        package_id: pkgLuckyBag,
        exito: false,
        pendiente: true,
        order_id: null,
        status: 'pending',
        costo: 0.81,
        player_id: '827612438819',
        error: null,
        httpStatus: null,
        timestamp: new Date().toISOString(),
      },
    ],
  });

  const saved = (await mockDb.collection('orders').doc(res.orderId).get()).data();
  assert.equal(saved.costoProveedorUsd, 1.62);
  assert.equal(saved.pricing.costUsd, 1.62);
  assert.equal(saved.gananciaNetaUsd, 0.52);
  assert.equal(saved.pricing.profitUsd, 0.52);
  assert.equal(saved.dispatch.calls[0].playerId, '827608062492');
  assert.equal(saved.dispatch.calls[1].playerId, '827612438819');

  // Caso B: retrocompatibilidad con payload viejo sin call.playerId ni costo en subOrden[1]
  const resLegacy = await syncWhatsappOrder({
    referencia: '0000043558',
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    clienteContacto: '584169894605@s.whatsapp.net',
    clienteNombre: 'Angel Rojas',
    userId: uid,
    juego: 'Blood Strike',
    gameId: 'blood-strike',
    paqueteNombre: 'Bolsa de la suerte + Bolsa de la suerte',
    productIds: [pkgLuckyBag, pkgLuckyBag],
    playerId: '827608062492, 827612438819',
    montoBs: 2215,
    tasaBcv: 1034.65,
    montoUsd: 2.14,
    costoProveedorUsd: 0,
    tipoDespacho: 'AUTOMATICO',
    estado: 'REVISION_MANUAL',
    subOrdenes: [
      {
        product_id: pkgLuckyBag,
        package_id: pkgLuckyBag,
        exito: false,
        order_id: null,
        status: 'failed',
        costo: 0.81,
        error: 'Invalid request',
        httpStatus: 400,
        timestamp: new Date().toISOString(),
      },
      {
        product_id: pkgLuckyBag,
        package_id: pkgLuckyBag,
        exito: false,
        pendiente: true,
        order_id: null,
        status: 'pending',
        costo: null,
        error: null,
        httpStatus: null,
        timestamp: new Date().toISOString(),
      },
    ],
  });

  const savedLegacy = (await mockDb.collection('orders').doc(resLegacy.orderId).get()).data();
  assert.equal(savedLegacy.costoProveedorUsd, 1.62);
  assert.equal(savedLegacy.gananciaNetaUsd, 0.52);
  assert.equal(savedLegacy.dispatch.calls[0].playerId, '827608062492');
  assert.equal(savedLegacy.dispatch.calls[1].playerId, '827612438819');
});

test('combo de 2 paquetes distintos al mismo ID suma ambos costos reales (Nivel 6 + Nivel 10)', async () => {
  const pkgNv6 = '00147efa-cc79-4767-8306-9b5dc45e2757';
  const pkgNv10 = '0d351e69-6360-42bc-9b83-94de2c26b4be';
  const res = await syncWhatsappOrder({
    referencia: '0000099111',
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    clienteContacto: '584121234567@s.whatsapp.net',
    clienteNombre: 'Combo FF',
    juego: 'Free Fire',
    gameId: 'free-fire',
    paqueteNombre: 'Pase Nivel 6 + Pase Nivel 10',
    productIds: [pkgNv6, pkgNv10],
    playerId: '1234567890',
    montoBs: 2500,
    tasaBcv: 1000,
    montoUsd: 2.5,
    costoProveedorUsd: 0,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
    subOrdenes: [
      {
        product_id: pkgNv6,
        package_id: pkgNv6,
        exito: true,
        order_id: 'co-nv6',
        status: 'exitosa',
        costo: 0.45,
        timestamp: new Date().toISOString(),
      },
      {
        product_id: pkgNv10,
        package_id: pkgNv10,
        exito: true,
        order_id: 'co-nv10',
        status: 'exitosa',
        costo: 0.92,
        timestamp: new Date().toISOString(),
      },
    ],
  });

  const saved = (await mockDb.collection('orders').doc(res.orderId).get()).data();
  assert.equal(saved.costoProveedorUsd, 1.37);
  assert.equal(saved.pricing.costUsd, 1.37);
  assert.equal(saved.gananciaNetaUsd, 1.13);
  assert.equal(saved.pricing.profitUsd, 1.13);
});

test('syncWhatsappOrder persiste sobranteBs/overpaymentBs y preserva pendingRefundBs sin alterar profitUsd', async () => {
  const ref = '008578639099';
  const orderId = `wa_${ref}`;
  store.set(`orders/${orderId}`, {
    code: 'RF-TEST99',
    uid: 'whatsapp:+584220397387',
    referencia: ref,
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    status: 'completed',
    payment: {
      method: 'pagomovil_bdv',
      reference: ref,
      pendingRefundBs: 410.29,
      overpaymentBs: 410.29,
      partials: [],
      paidBs: 5250,
    },
    pricing: {
      totalBs: 4839.71,
      totalUsd: 4.67,
      costUsd: 3.4,
      profitUsd: 1.27,
    },
  });

  const res = await syncWhatsappOrder({
    referencia: ref,
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    clienteContacto: '584220397387@s.whatsapp.net',
    clienteNombre: 'Reyes',
    juego: 'Free Fire',
    gameId: 'free-fire',
    paqueteNombre: '520+52💎',
    playerId: '8755260093',
    montoBs: 5250,
    tasaBcv: 1036.34,
    montoUsd: 5.07,
    costoProveedorUsd: 3.4,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
    sobranteBs: 410.29,
    subOrdenes: [],
  });

  const saved = (await mockDb.collection('orders').doc(res.orderId).get()).data();
  assert.equal(saved.sobranteBs, 410.29);
  assert.equal(saved.payment.overpaymentBs, 410.29);
  assert.equal(saved.pricing.overpaymentBs, 410.29);
  assert.equal(saved.payment.pendingRefundBs, 410.29);
  // profitUsd sigue siendo exactamente montoUsd - costoProveedorUsd (sin sumar/restar sobranteBs)
  assert.equal(saved.pricing.profitUsd, 1.67);
});

test('syncWhatsappOrder enlaza orderId y orderCode en bankLedger cmp_* existente sin duplicarlo ni alterar amountBs', async () => {
  const ref = '008599112233';
  const cleanRef = '8599112233';
  const accountKey = '0102-V32463319-04222003851';
  const existingId = `inflow_${accountKey}_${cleanRef}`;
  const oldTs = Timestamp.fromMillis(Date.now() - 600_000);
  store.set(`bankLedger/${existingId}`, {
    type: 'inflow',
    accountKey,
    bankCode: '0102',
    bankName: 'Banco de Venezuela',
    cedula: 'V32463319',
    phone: '04222003851',
    amountBs: 1800,
    source: 'whatsapp',
    orderId: 'cmp_prev_wa_1',
    orderCode: null,
    reference: cleanRef,
    note: 'Comprobante previo Pabilo',
    createdAt: oldTs,
    createdBy: 'bot',
  });

  const res = await syncWhatsappOrder({
    referencia: ref,
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    clienteContacto: '584220397387@s.whatsapp.net',
    clienteNombre: 'Carlos',
    juego: 'Free Fire',
    gameId: 'free-fire',
    paqueteNombre: '100+10💎',
    playerId: '123456789',
    montoBs: 1800,
    tasaBcv: 1000,
    montoUsd: 1.8,
    costoProveedorUsd: 1.2,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
    subOrdenes: [],
  });

  const ledgerKeys = [...store.keys()].filter((k) => k.startsWith('bankLedger/inflow_') && k.includes(cleanRef));
  assert.equal(ledgerKeys.length, 1, 'No debe crear un segundo inflow_ para esa referencia');
  const updated = store.get(`bankLedger/${existingId}`);
  assert.equal(updated.orderId, res.orderId);
  assert.equal(updated.orderCode, res.code);
  assert.equal(updated.previousOrderId, 'cmp_prev_wa_1');
  assert.equal(updated.amountBs, 1800, 'No debe alterar el monto original');
  assert.ok(updated.updatedAt);
});

test('syncWhatsappOrder promueve candados efímeros cmp_* de WhatsApp a wa_* sin devolver 409 y sigue bloqueando conflictos reales', async () => {
  const ref = '008597048661';
  const cleanRef = '8597048661';
  const cmpId = 'cmp_1798810040804_z893i6';
  const pabiloId = '6b37a9b6a89763f959b0322c';
  const bankRef = '677297048661';

  for (const [docId, extra] of [
    [cleanRef, { reference: cleanRef }],
    [`bank_ref_${cleanRef}`, { reference: cleanRef }],
    [`pabilo_id_${pabiloId}`, { reference: cleanRef, pabiloId }],
    [`bank_ref_${bankRef}`, { reference: cleanRef, bankReferenceId: bankRef }],
  ]) {
    store.set(`paymentRefs/${docId}`, {
      orderId: cmpId,
      orderCode: cmpId,
      canal: 'WHATSAPP',
      source: 'whatsapp_pabilo',
      amountBs: 3899.23,
      createdAt: Timestamp.now(),
      ...extra,
    });
  }

  const res = await syncWhatsappOrder({
    referencia: ref,
    canal: 'WHATSAPP',
    origen: 'WHATSAPP',
    clienteContacto: '584122810655@s.whatsapp.net',
    clienteNombre: 'Kzz',
    juego: 'Blood Strike',
    gameId: 'blood-strike',
    paqueteNombre: '425 Oro',
    playerId: '825204016367',
    montoBs: 3899.23,
    tasaBcv: 1036.34,
    montoUsd: 3.76,
    costoProveedorUsd: 2.82,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
    subOrdenes: [],
    providerResponse: {
      data: {
        user_bank_payment: {
          id: pabiloId,
          bank_reference_id: `0${bankRef}`,
        },
      },
    },
  });

  assert.equal(res.orderId, `wa_${cleanRef}`);
  assert.equal(store.get(`paymentRefs/${cleanRef}`).orderId, `wa_${cleanRef}`);
  assert.equal(store.get(`paymentRefs/pabilo_id_${pabiloId}`).orderId, `wa_${cleanRef}`);

  // Conflicto real con orden web existente DEBE seguir rechazando con failed-precondition
  const conflictRef = '009988776655';
  const conflictClean = '9988776655';
  store.set(`paymentRefs/${conflictClean}`, {
    orderId: 'web_order_real_1',
    orderCode: 'RF-123456',
    canal: 'WEB',
    reference: conflictClean,
    createdAt: Timestamp.now(),
  });
  await assert.rejects(
    () =>
      syncWhatsappOrder({
        referencia: conflictRef,
        canal: 'WHATSAPP',
        origen: 'WHATSAPP',
        clienteContacto: '584122810655@s.whatsapp.net',
        juego: 'Blood Strike',
        paqueteNombre: '105 Oro',
        playerId: '825204016367',
        montoBs: 950,
        tasaBcv: 1036.34,
        montoUsd: 0.92,
        tipoDespacho: 'AUTOMATICO',
        estado: 'COMPLETADO',
        subOrdenes: [],
      }),
    /asociada a otra orden/i
  );
});

function round2(n) {
  return Math.round(n * 100) / 100;
}