const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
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
    collection: (sub) => makeCollectionRef(`${docPath}/${sub}`),
    get: async () => makeSnap(docPath),
    set: async (data, options) => {
      const next = options?.merge ? deepMerge(store.get(docPath), data) : deepMerge({}, data);
      store.set(docPath, next);
    },
    update: async (patch) => {
      const current = clone(store.get(docPath) || {});
      for (const [k, v] of Object.entries(patch || {})) {
        if (k.includes('.')) {
          const parts = k.split('.');
          let cursor = current;
          for (let i = 0; i < parts.length - 1; i++) {
            cursor[parts[i]] = cursor[parts[i]] || {};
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
  return {
    ...makeQuery(colPath),
    doc: (docId) => {
      const id = docId || `auto_${++autoIdCounter}`;
      return makeDocRef(`${colPath}/${id}`);
    },
    add: async (data) => {
      const id = `auto_${++autoIdCounter}`;
      const docPath = `${colPath}/${id}`;
      store.set(docPath, deepMerge({}, data));
      return makeDocRef(docPath);
    },
  };
}

const mockDb = {
  collection: (name) => makeCollectionRef(name),
  runTransaction: async (fn) => {
    const run = txChain.then(async () => {
      const pending = [];
      const tx = {
        get: async (ref) => makeSnap(ref.path),
        set: (ref, data, options) => pending.push({ type: 'set', ref, data, options }),
        update: (ref, patch) => pending.push({ type: 'update', ref, patch }),
        delete: (ref) => pending.push({ type: 'delete', ref }),
      };
      const result = await fn(tx);
      for (const op of pending) {
        if (op.type === 'set') await op.ref.set(op.data, op.options);
        if (op.type === 'update') await op.ref.update(op.patch);
        if (op.type === 'delete') await op.ref.delete();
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
        { tier: 'diamante', label: 'Diamante', minSpentUsd: 1000, discountPercent: 5, profile: 'Partner' },
      ],
    }),
  },
};

process.env.SYNC_SECRET_KEY = 'super-secret-sync-key-2026';

const {
  normalizeWhatsappPhoneE164,
  getPhoneLookupVariants,
} = require('../lib/lib/phone.js');
const {
  ADMIN_FALLBACK_UID,
  ADMIN_FALLBACK_EMAIL,
  normalizeWhatsappPhone,
  syncWhatsappOrder,
  getWhatsappGuestStatsForOrder,
} = require('../lib/services/whatsappSync.js');

async function seedAdminUser() {
  await mockDb.collection('users').doc(ADMIN_FALLBACK_UID).set({
    email: ADMIN_FALLBACK_EMAIL,
    displayName: 'Administrador',
    role: 'admin',
    phone: '04122686326',
    phoneNormalized: '+584122686326',
    tier: 'diamante',
    points: 5000,
    stats: {
      totalOrders: 10,
      completedOrders: 10,
      totalSpentUsd: 100,
      lastOrderAt: null,
    },
  });
}

test('1) Normalización VE/E.164 y rechazo explícito de @lid y valores vacíos', () => {
  const inputs = [
    '04145365294',
    '4145365294',
    '584145365294',
    '+58 414-5365294',
    '584145365294@s.whatsapp.net',
    '584145365294@c.us',
  ];
  for (const raw of inputs) {
    assert.equal(normalizeWhatsappPhoneE164(raw), '+584145365294', `falló para ${raw}`);
  }

  assert.deepEqual(getPhoneLookupVariants('04145365294'), [
    '+584145365294',
    '584145365294',
    '04145365294',
    '4145365294',
  ]);

  assert.equal(normalizeWhatsappPhoneE164(''), null);
  assert.equal(normalizeWhatsappPhoneE164(null), null);
  assert.equal(normalizeWhatsappPhoneE164('123456789012345@lid'), null);
  assert.equal(normalizeWhatsappPhoneE164('120363022222222@g.us'), null);
  assert.equal(normalizeWhatsappPhoneE164('sin-numero'), null);

  const lidParsed = normalizeWhatsappPhone('123456789012345@lid');
  assert.equal(lidParsed.e164, '');
  assert.equal(lidParsed.isValid, false);
  assert.equal(lidParsed.isLid, true);
  assert.deepEqual(lidParsed.candidates, []);
});

test('2) Orden WhatsApp con teléfono en formato 0414/58414/+58414 se asocia al usuario real en users', async () => {
  for (const storedFormat of ['04145365294', '584145365294', '+584145365294']) {
    store.clear();
    await seedAdminUser();

    await mockDb.collection('users').doc('real-user-1').set({
      email: 'cliente.real@gmail.com',
      displayName: 'Cliente Real',
      role: 'user',
      phone: storedFormat,
      tier: 'hierro',
      points: 0,
      stats: { totalOrders: 0, completedOrders: 0, totalSpentUsd: 0, lastOrderAt: null },
    });

    const ref = `206866${storedFormat.length}`;
    const result = await syncWhatsappOrder({
      referencia: ref,
      clienteContacto: '584145365294@s.whatsapp.net',
      juego: 'Free Fire',
      paqueteNombre: '520 Diamantes',
      playerId: '5784832055',
      montoBs: 4600,
      tasaBcv: 1000,
      montoUsd: 4.6,
      tipoDespacho: 'AUTOMATICO',
      estado: 'COMPLETADO',
    });

    assert.equal(result.matchedUserId, 'real-user-1');
    const saved = (await mockDb.collection('orders').doc(result.orderId).get()).data();
    assert.equal(saved.uid, 'real-user-1');
    assert.equal(saved.userId, 'real-user-1');
    assert.equal(saved.customerPhoneNormalized, '+584145365294');
    assert.equal(saved.customerEmail, 'cliente.real@gmail.com');
    assert.equal(saved.customerSource, 'whatsapp_registered');
    assert.equal(saved.isGuestWhatsapp, false);

    const adminAfter = (await mockDb.collection('users').doc(ADMIN_FALLBACK_UID).get()).data();
    assert.equal(adminAfter.stats.completedOrders, 10);
    assert.equal(adminAfter.stats.totalSpentUsd, 100);
  }
});

test('3) Orden WhatsApp sin usuario en users (incluso si admin compró ese playerId antes) queda como whatsapp_guest y JAMÁS cae en admin', async () => {
  store.clear();
  await seedAdminUser();

  // Simula el escenario real de producción: el admin compró ese mismo playerId en la Web
  await mockDb.collection('orders').doc('web-admin-prev').set({
    uid: ADMIN_FALLBACK_UID,
    userId: ADMIN_FALLBACK_UID,
    playerId: '5784832055',
    origen: 'WEB',
    status: 'completed',
    pricing: { totalUsd: 4.6 },
  });

  const result = await syncWhatsappOrder({
    orderId: 'wa_000000206866',
    code: 'WA-206866',
    referencia: '000000206866',
    clienteContacto: '+584145365294',
    clienteNombre: 'Administrador', // intenta contaminar nombre
    juego: 'Free Fire',
    paqueteNombre: '520 Diamantes',
    playerId: '5784832055',
    montoBs: 4600,
    tasaBcv: 1000,
    montoUsd: 4.6,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
  });

  assert.equal(result.matchedUserId, null);
  const saved = (await mockDb.collection('orders').doc('wa_000000206866').get()).data();
  assert.equal(saved.uid, 'whatsapp:+584145365294');
  assert.equal(saved.userId, null);
  assert.equal(saved.customerEmail, null);
  assert.equal(saved.user.email, null);
  assert.equal(saved.customerName, 'Cliente WhatsApp');
  assert.equal(saved.customerPhone, '+584145365294');
  assert.equal(saved.customerPhoneNormalized, '+584145365294');
  assert.equal(saved.customerSource, 'whatsapp_guest');
  assert.equal(saved.isGuestWhatsapp, true);

  const adminAfter = (await mockDb.collection('users').doc(ADMIN_FALLBACK_UID).get()).data();
  assert.equal(adminAfter.stats.totalOrders, 10);
  assert.equal(adminAfter.stats.completedOrders, 10);
  assert.equal(adminAfter.stats.totalSpentUsd, 100);
});

test('4) Orden WhatsApp con teléfono vacío o @lid jamás cae en el admin y preserva whatsappRawJid', async () => {
  store.clear();
  await seedAdminUser();

  const resLid = await syncWhatsappOrder({
    referencia: '99887766',
    clienteContacto: '165055512349999@lid',
    clienteNombre: 'Pedro Perez',
    juego: 'Free Fire',
    paqueteNombre: '100 Diamantes',
    playerId: '111222333',
    montoBs: 1000,
    tasaBcv: 1000,
    montoUsd: 1.0,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
  });

  assert.equal(resLid.matchedUserId, null);
  const savedLid = (await mockDb.collection('orders').doc(resLid.orderId).get()).data();
  assert.equal(savedLid.userId, null);
  assert.equal(savedLid.uid, 'whatsapp:99887766');
  assert.equal(savedLid.customerPhone, null);
  assert.equal(savedLid.customerPhoneNormalized, null);
  assert.equal(savedLid.customerEmail, null);
  assert.equal(savedLid.customerName, 'Pedro Perez');
  assert.equal(savedLid.whatsappRawJid, '165055512349999@lid');
  assert.equal(savedLid.isGuestWhatsapp, true);

  const resEmpty = await syncWhatsappOrder({
    referencia: '99887767',
    clienteContacto: '',
    juego: 'Free Fire',
    paqueteNombre: '100 Diamantes',
    playerId: '111222334',
    montoBs: 1000,
    tasaBcv: 1000,
    montoUsd: 1.0,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
  });

  const savedEmpty = (await mockDb.collection('orders').doc(resEmpty.orderId).get()).data();
  assert.equal(savedEmpty.userId, null);
  assert.notEqual(savedEmpty.uid, ADMIN_FALLBACK_UID);
  assert.equal(savedEmpty.customerEmail, null);

  const adminAfter = (await mockDb.collection('users').doc(ADMIN_FALLBACK_UID).get()).data();
  assert.equal(adminAfter.stats.completedOrders, 10);
});

test('5) Payload con userId de admin y teléfono de tercero ignora al admin y resuelve cliente real o invitado', async () => {
  store.clear();
  await seedAdminUser();

  await mockDb.collection('users').doc('real-user-2').set({
    email: 'tercero@gmail.com',
    displayName: 'Tercero Real',
    role: 'user',
    phone: '+584241112233',
    phoneNormalized: '+584241112233',
    tier: 'hierro',
    points: 0,
    stats: { totalOrders: 0, completedOrders: 0, totalSpentUsd: 0, lastOrderAt: null },
  });

  // Caso 5A: existe usuario real con ese teléfono -> se asigna al usuario real ignorando userId de admin
  const resRegistered = await syncWhatsappOrder({
    referencia: '55443322',
    userId: ADMIN_FALLBACK_UID,
    clienteContacto: '04241112233',
    juego: 'Free Fire',
    paqueteNombre: '310 Diamantes',
    playerId: '777111222',
    montoBs: 3000,
    tasaBcv: 1000,
    montoUsd: 3.0,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
  });
  assert.equal(resRegistered.matchedUserId, 'real-user-2');
  const ordRegistered = (await mockDb.collection('orders').doc(resRegistered.orderId).get()).data();
  assert.equal(ordRegistered.uid, 'real-user-2');
  assert.equal(ordRegistered.userId, 'real-user-2');

  // Caso 5B: no existe usuario real con ese teléfono -> queda como guest ignorando userId de admin
  const resGuest = await syncWhatsappOrder({
    referencia: '55443399',
    userId: ADMIN_FALLBACK_UID,
    clienteContacto: '04169998877',
    juego: 'Free Fire',
    paqueteNombre: '100 Diamantes',
    playerId: '888111222',
    montoBs: 1000,
    tasaBcv: 1000,
    montoUsd: 1.0,
    tipoDespacho: 'AUTOMATICO',
    estado: 'COMPLETADO',
  });
  assert.equal(resGuest.matchedUserId, null);
  const ordGuest = (await mockDb.collection('orders').doc(resGuest.orderId).get()).data();
  assert.equal(ordGuest.uid, 'whatsapp:+584169998877');
  assert.equal(ordGuest.userId, null);
  assert.equal(ordGuest.isGuestWhatsapp, true);

  const adminAfter = (await mockDb.collection('users').doc(ADMIN_FALLBACK_UID).get()).data();
  assert.equal(adminAfter.stats.completedOrders, 10);
});

test('6) getWhatsappGuestStatsForOrder agrupa solo órdenes completadas del mismo teléfono sin mezclar otros clientes ni admin', async () => {
  store.clear();
  await seedAdminUser();

  await mockDb.collection('orders').doc('wa_000000206866').set({
    uid: 'whatsapp:+584145365294',
    userId: null,
    clienteContacto: '+584145365294',
    customerPhoneNormalized: '+584145365294',
    status: 'completed',
    pricing: { totalUsd: 4.6 },
    montoUsd: 4.6,
  });
  await mockDb.collection('orders').doc('wa_000000243296').set({
    uid: 'whatsapp:+584145365294',
    userId: null,
    clienteContacto: '04145365294', // formato legacy distinto
    status: 'completed',
    pricing: { totalUsd: 2.4 },
    montoUsd: 2.4,
  });
  await mockDb.collection('orders').doc('wa_pending_same_phone').set({
    uid: 'whatsapp:+584145365294',
    userId: null,
    clienteContacto: '+584145365294',
    customerPhoneNormalized: '+584145365294',
    status: 'in_review', // NO completada: no debe sumar
    pricing: { totalUsd: 10.0 },
  });
  await mockDb.collection('orders').doc('wa_other_phone').set({
    uid: 'whatsapp:+584160424007',
    userId: null,
    clienteContacto: '+584160424007',
    customerPhoneNormalized: '+584160424007',
    status: 'completed',
    pricing: { totalUsd: 50.0 },
  });
  await mockDb.collection('orders').doc('web_admin_order').set({
    uid: ADMIN_FALLBACK_UID,
    userId: ADMIN_FALLBACK_UID,
    clienteContacto: 'soporterefillstore@gmail.com',
    status: 'completed',
    pricing: { totalUsd: 200.0 },
  });

  const stats = await getWhatsappGuestStatsForOrder({
    id: 'wa_000000206866',
    uid: 'whatsapp:+584145365294',
    customerPhoneNormalized: '+584145365294',
    status: 'completed',
    pricing: { totalUsd: 4.6 },
  });

  assert.equal(stats.phoneNormalized, '+584145365294');
  assert.equal(stats.completedOrders, 2);
  assert.equal(stats.totalSpentUsd, 7.0);
});
