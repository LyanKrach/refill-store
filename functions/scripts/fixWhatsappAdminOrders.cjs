'use strict';

const admin = require('firebase-admin');

const DEFAULT_PROJECT_ID = 'refill-e254f';
const ADMIN_UID = 'R54P6h2PuIVLNlpqBCmoNYUJ5gH3';
const ADMIN_EMAIL = 'soporterefillstore@gmail.com';
const BATCH_LIMIT = 400;

const DEFAULT_TIERS = [
  { tier: 'hierro', minSpentUsd: 0 },
  { tier: 'bronce', minSpentUsd: 20 },
  { tier: 'plata', minSpentUsd: 50 },
  { tier: 'oro', minSpentUsd: 100 },
  { tier: 'platino', minSpentUsd: 200 },
  { tier: 'esmeralda', minSpentUsd: 350 },
  { tier: 'rubi', minSpentUsd: 500 },
  { tier: 'diamante', minSpentUsd: 800 },
];

function isLidIdentifier(raw) {
  if (!raw) return false;
  return /@lid\b/i.test(String(raw).trim());
}

function normalizeWhatsappPhoneE164(raw) {
  if (!raw) return null;
  let cleaned = String(raw).trim();
  if (!cleaned || isLidIdentifier(cleaned)) return null;

  if (cleaned.includes('@')) {
    const atIdx = cleaned.indexOf('@');
    const domain = cleaned.slice(atIdx).toLowerCase();
    if (domain !== '@s.whatsapp.net' && domain !== '@c.us') {
      return null;
    }
    cleaned = cleaned.slice(0, atIdx).trim();
  }

  if (!cleaned) return null;
  if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2);
  }
  const hasPlus = cleaned.startsWith('+');
  const digits = cleaned.replace(/\D/g, '');
  if (!digits || digits.length < 7 || digits.length > 15) return null;

  let e164 = '';
  if (digits.startsWith('58') && digits.length === 12) {
    e164 = `+${digits}`;
  } else if (digits.startsWith('0') && digits.length === 11 && (digits[1] === '4' || digits[1] === '2')) {
    e164 = `+58${digits.slice(1)}`;
  } else if (digits.length === 10 && (digits.startsWith('4') || digits.startsWith('2'))) {
    e164 = `+58${digits}`;
  } else if (hasPlus) {
    e164 = `+${digits}`;
  } else if (digits.length === 11 && digits.startsWith('1')) {
    e164 = `+${digits}`;
  } else if (digits.length === 10) {
    e164 = `+58${digits}`;
  } else if (!digits.startsWith('0')) {
    e164 = `+${digits}`;
  } else {
    return null;
  }

  return /^\+[1-9]\d{7,14}$/.test(e164) ? e164 : null;
}

function getPhoneLookupVariants(raw) {
  const e164 = normalizeWhatsappPhoneE164(raw);
  if (!e164) return [];
  if (e164.startsWith('+58') && e164.length === 13) {
    const national = e164.slice(3);
    return Array.from(new Set([e164, `58${national}`, `0${national}`, national]));
  }
  return Array.from(new Set([e164, e164.slice(1)]));
}

function round(value, decimals = 2) {
  const factor = Math.pow(10, decimals);
  return Math.round((Number(value || 0) + Number.EPSILON) * factor) / factor;
}

function isAdminUser(docId, data) {
  if (!data) return docId === ADMIN_UID;
  if (docId === ADMIN_UID || data.role === 'admin') return true;
  const email = String(data.email || '').trim().toLowerCase();
  return email === ADMIN_EMAIL;
}

function isWhatsappOrder(orderId, orderData) {
  if (String(orderId).startsWith('wa_')) return true;
  if (!orderData) return false;
  if (orderData.origen === 'WHATSAPP' || orderData.canal === 'WHATSAPP') return true;
  if (orderData.source === 'whatsapp') return true;
  if (orderData.meta && orderData.meta.ip === 'whatsapp-bot') return true;
  return false;
}

function sanitizeGuestName(orderData) {
  const candidates = [
    orderData.customerName,
    orderData.clienteNombre,
    orderData.user && orderData.user.displayName,
  ];
  for (const raw of candidates) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const low = clean.toLowerCase();
    if (
      low === 'administrador' ||
      low === 'admin' ||
      low === ADMIN_EMAIL ||
      low === 'desconocido'
    ) {
      continue;
    }
    return clean;
  }
  return 'Cliente WhatsApp';
}

function extractOrderUsd(orderData) {
  const pricingUsd = orderData && orderData.pricing && orderData.pricing.totalUsd;
  const raw = pricingUsd !== undefined && pricingUsd !== null ? pricingUsd : orderData.montoUsd;
  return round(Number(raw || 0) || 0, 2);
}

function extractRawContact(orderData) {
  return (
    orderData.customerPhoneNormalized ||
    orderData.customerPhone ||
    orderData.clienteContacto ||
    orderData.contactPhone ||
    orderData.chatJid ||
    ''
  );
}

function computeTier(spentUsd, ladder) {
  const sorted = [...ladder].sort((a, b) => Number(a.minSpentUsd) - Number(b.minSpentUsd));
  let matched = sorted[0]?.tier || 'hierro';
  for (const item of sorted) {
    if (spentUsd >= Number(item.minSpentUsd)) {
      matched = item.tier;
    }
  }
  return matched;
}

function summarizeOrders(orderDocs) {
  let totalOrders = 0;
  let completedOrders = 0;
  let totalSpentUsd = 0;
  let lastOrderAt = null;
  let lastOrderMs = 0;

  for (const entry of orderDocs) {
    const data = entry.data;
    totalOrders += 1;
    if (data.status === 'completed') {
      completedOrders += 1;
      totalSpentUsd = round(totalSpentUsd + extractOrderUsd(data), 2);
      const ts = data.createdAt;
      const ms = ts && typeof ts.toMillis === 'function' ? ts.toMillis() : 0;
      if (ms > lastOrderMs) {
        lastOrderMs = ms;
        lastOrderAt = ts;
      }
    }
  }

  return { totalOrders, completedOrders, totalSpentUsd, lastOrderAt };
}

async function run() {
  const apply = process.argv.includes('--apply');
  if (!admin.apps.length) {
    admin.initializeApp({ projectId: DEFAULT_PROJECT_ID });
  }
  const db = admin.firestore();

  const [adminSnap, allUsersSnap, appCfgSnap, byUidSnap, byUserIdSnap, byEmailSnap] =
    await Promise.all([
      db.collection('users').doc(ADMIN_UID).get(),
      db.collection('users').get(),
      db.collection('config').doc('app').get(),
      db.collection('orders').where('uid', '==', ADMIN_UID).get(),
      db.collection('orders').where('userId', '==', ADMIN_UID).get(),
      db.collection('orders').where('user.email', '==', ADMIN_EMAIL).get(),
    ]);

  const ladder =
    (appCfgSnap.exists && Array.isArray(appCfgSnap.data()?.tiers) && appCfgSnap.data().tiers) ||
    DEFAULT_TIERS;

  const adminData = adminSnap.exists ? adminSnap.data() : {};
  const adminOwnPhone = normalizeWhatsappPhoneE164(
    adminData.phoneNormalized || adminData.phone || null
  );

  // Indexar usuarios no-admin por variantes de teléfono
  const phoneToUser = new Map();
  const usersById = new Map();
  for (const doc of allUsersSnap.docs) {
    const data = doc.data();
    usersById.set(doc.id, { uid: doc.id, ...data });
    if (isAdminUser(doc.id, data)) continue;

    const candidates = new Set([
      ...getPhoneLookupVariants(data.phoneNormalized),
      ...getPhoneLookupVariants(data.phone),
    ]);
    for (const variant of candidates) {
      if (!phoneToUser.has(variant)) {
        phoneToUser.set(variant, { uid: doc.id, ...data });
      }
    }
  }

  // Deduplicar órdenes asignadas actualmente al admin
  const adminOrderMap = new Map();
  for (const snap of [byUidSnap, byUserIdSnap, byEmailSnap]) {
    for (const doc of snap.docs) {
      if (!adminOrderMap.has(doc.id)) {
        adminOrderMap.set(doc.id, { id: doc.id, ref: doc.ref, data: doc.data() });
      }
    }
  }

  const allAdminOrders = Array.from(adminOrderMap.values());
  const webOrders = [];
  const whatsappOrders = [];
  for (const entry of allAdminOrders) {
    if (isWhatsappOrder(entry.id, entry.data)) {
      whatsappOrders.push(entry);
    } else {
      webOrders.push(entry);
    }
  }

  const actions = [];
  const counts = {
    REASSIGN_TO_USER: 0,
    CONVERT_TO_WA_GUEST: 0,
    KEEP_ADMIN: 0,
  };
  const reassignedByUid = new Map();

  for (const entry of whatsappOrders) {
    const d = entry.data;
    const rawContact = extractRawContact(d);
    const normalizedPhone = normalizeWhatsappPhoneE164(rawContact);
    const variants = getPhoneLookupVariants(normalizedPhone);

    let matchedUser = null;
    for (const v of variants) {
      if (phoneToUser.has(v)) {
        matchedUser = phoneToUser.get(v);
        break;
      }
    }

    if (matchedUser) {
      counts.REASSIGN_TO_USER += 1;
      if (!reassignedByUid.has(matchedUser.uid)) {
        reassignedByUid.set(matchedUser.uid, { user: matchedUser, orders: [] });
      }
      reassignedByUid.get(matchedUser.uid).orders.push(entry);

      actions.push({
        orderId: entry.id,
        code: d.code || entry.id,
        action: 'REASSIGN_TO_USER',
        phoneNormalized: normalizedPhone,
        rawContact,
        status: d.status,
        montoUsd: extractOrderUsd(d),
        targetUid: matchedUser.uid,
        targetEmail: matchedUser.email || null,
        targetName: matchedUser.displayName || null,
        patch: {
          uid: matchedUser.uid,
          userId: matchedUser.uid,
          user: {
            email: matchedUser.email || null,
            displayName: matchedUser.displayName || 'Cliente',
            photoURL: matchedUser.photoURL || null,
          },
          clienteContacto: normalizedPhone || '',
          contactPhone: normalizedPhone,
          customerPhone: normalizedPhone,
          customerPhoneNormalized: normalizedPhone,
          customerEmail: matchedUser.email || null,
          customerName: matchedUser.displayName || 'Cliente',
          customerSource: 'whatsapp_registered',
          isGuestWhatsapp: false,
        },
      });
    } else if (normalizedPhone && adminOwnPhone && normalizedPhone === adminOwnPhone) {
      counts.KEEP_ADMIN += 1;
      actions.push({
        orderId: entry.id,
        code: d.code || entry.id,
        action: 'KEEP_ADMIN',
        phoneNormalized: normalizedPhone,
        rawContact,
        status: d.status,
        montoUsd: extractOrderUsd(d),
        patch: null,
      });
    } else {
      counts.CONVERT_TO_WA_GUEST += 1;
      const safeName = sanitizeGuestName(d);
      const refFallback = String(d.referencia || entry.id.replace(/^wa_/, '') || entry.id).trim();
      const guestUid = `whatsapp:${normalizedPhone || refFallback}`;
      const rawJid =
        isLidIdentifier(rawContact) || (!normalizedPhone && String(rawContact || '').trim())
          ? String(rawContact).trim()
          : d.whatsappRawJid || null;

      actions.push({
        orderId: entry.id,
        code: d.code || entry.id,
        action: 'CONVERT_TO_WA_GUEST',
        phoneNormalized: normalizedPhone,
        rawContact,
        status: d.status,
        montoUsd: extractOrderUsd(d),
        guestUid,
        safeName,
        patch: {
          uid: guestUid,
          userId: null,
          user: {
            email: null,
            displayName: safeName,
            photoURL: null,
          },
          clienteContacto: normalizedPhone || '',
          contactPhone: normalizedPhone,
          customerPhone: normalizedPhone,
          customerPhoneNormalized: normalizedPhone,
          customerEmail: null,
          customerName: safeName,
          customerSource: 'whatsapp_guest',
          isGuestWhatsapp: true,
          ...(rawJid ? { whatsappRawJid: rawJid } : {}),
        },
      });
    }
  }

  // Recalcular métricas del admin (órdenes restantes = webOrders + KEEP_ADMIN)
  const keptWaOrders = whatsappOrders.filter((e) =>
    actions.some((a) => a.orderId === e.id && a.action === 'KEEP_ADMIN')
  );
  const remainingAdminOrders = [...webOrders, ...keptWaOrders];
  const adminRecalc = summarizeOrders(remainingAdminOrders);
  const adminRecalcTier = computeTier(adminRecalc.totalSpentUsd, ladder);

  // Delta respecto a los contadores actuales almacenados en users/{ADMIN_UID}
  const removedWaOrders = whatsappOrders.filter((e) =>
    actions.some((a) => a.orderId === e.id && a.action !== 'KEEP_ADMIN')
  );
  const removedSummary = summarizeOrders(removedWaOrders);
  const adminBeforeStats = {
    totalOrders: Number(adminData.stats?.totalOrders ?? 0),
    completedOrders: Number(adminData.stats?.completedOrders ?? 0),
    totalSpentUsd: round(Number(adminData.stats?.totalSpentUsd ?? 0), 2),
    tier: adminData.tier || 'hierro',
    points: Number(adminData.points ?? 0),
  };

  // Recalcular métricas para usuarios con órdenes reasignadas
  const affectedUsersReport = [];
  for (const [uid, info] of reassignedByUid.entries()) {
    const existingSnap = await db.collection('orders').where('uid', '==', uid).get();
    const combined = new Map();
    for (const doc of existingSnap.docs) {
      combined.set(doc.id, { id: doc.id, data: doc.data() });
    }
    for (const o of info.orders) {
      combined.set(o.id, { id: o.id, data: o.data });
    }
    const afterStats = summarizeOrders(Array.from(combined.values()));
    const afterTier = computeTier(afterStats.totalSpentUsd, ladder);
    affectedUsersReport.push({
      uid,
      email: info.user.email || null,
      reassignedOrders: info.orders.length,
      before: {
        totalOrders: Number(info.user.stats?.totalOrders ?? 0),
        completedOrders: Number(info.user.stats?.completedOrders ?? 0),
        totalSpentUsd: round(Number(info.user.stats?.totalSpentUsd ?? 0), 2),
        tier: info.user.tier || 'hierro',
      },
      after: {
        totalOrders: afterStats.totalOrders,
        completedOrders: afterStats.completedOrders,
        totalSpentUsd: afterStats.totalSpentUsd,
        tier: afterTier,
        lastOrderAt: afterStats.lastOrderAt,
      },
    });
  }

  if (apply) {
    const writes = [];
    for (const act of actions) {
      if (!act.patch) continue;
      writes.push({
        ref: db.collection('orders').doc(act.orderId),
        data: { ...act.patch, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      });
    }

    writes.push({
      ref: db.collection('users').doc(ADMIN_UID),
      data: {
        stats: {
          totalOrders: adminRecalc.totalOrders,
          completedOrders: adminRecalc.completedOrders,
          totalSpentUsd: adminRecalc.totalSpentUsd,
          lastOrderAt: adminRecalc.lastOrderAt || null,
        },
        tier: adminRecalcTier,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
    });

    for (const u of affectedUsersReport) {
      writes.push({
        ref: db.collection('users').doc(u.uid),
        data: {
          stats: {
            totalOrders: u.after.totalOrders,
            completedOrders: u.after.completedOrders,
            totalSpentUsd: u.after.totalSpentUsd,
            lastOrderAt: u.after.lastOrderAt || null,
          },
          tier: u.after.tier,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
      });
    }

    for (let i = 0; i < writes.length; i += BATCH_LIMIT) {
      const batch = db.batch();
      for (const item of writes.slice(i, i + BATCH_LIMIT)) {
        batch.set(item.ref, item.data, { merge: true });
      }
      await batch.commit();
    }
  }

  const sample = [];
  const targetSample = actions.find((a) => a.orderId === 'wa_000000206866');
  if (targetSample) sample.push(targetSample);
  for (const act of actions) {
    if (sample.length >= 5) break;
    if (!sample.some((s) => s.orderId === act.orderId)) {
      sample.push(act);
    }
  }

  const report = {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    adminUid: ADMIN_UID,
    adminEmail: ADMIN_EMAIL,
    adminOwnPhone,
    totalAdminOrdersScanned: allAdminOrders.length,
    webOrdersRemaining: webOrders.length,
    whatsappOrdersDetected: whatsappOrders.length,
    classification: counts,
    removedFromAdminWhatsappSummary: {
      totalOrders: removedSummary.totalOrders,
      completedOrders: removedSummary.completedOrders,
      totalSpentUsd: removedSummary.totalSpentUsd,
    },
    adminStatsComparison: {
      beforeStored: adminBeforeStats,
      afterRecalculatedFromRemainingOrders: {
        totalOrders: adminRecalc.totalOrders,
        completedOrders: adminRecalc.completedOrders,
        totalSpentUsd: adminRecalc.totalSpentUsd,
        tier: adminRecalcTier,
      },
      afterDeltaMinusRemovedWa: {
        totalOrders: Math.max(0, adminBeforeStats.totalOrders - removedSummary.totalOrders),
        completedOrders: Math.max(
          0,
          adminBeforeStats.completedOrders - removedSummary.completedOrders
        ),
        totalSpentUsd: round(
          Math.max(0, adminBeforeStats.totalSpentUsd - removedSummary.totalSpentUsd),
          2
        ),
      },
    },
    reassignedUsers: affectedUsersReport.map((u) => ({
      uid: u.uid,
      email: u.email,
      reassignedOrders: u.reassignedOrders,
      before: u.before,
      after: {
        totalOrders: u.after.totalOrders,
        completedOrders: u.after.completedOrders,
        totalSpentUsd: u.after.totalSpentUsd,
        tier: u.after.tier,
      },
    })),
    sample5Orders: sample.map((s) => ({
      orderId: s.orderId,
      code: s.code,
      action: s.action,
      phoneNormalized: s.phoneNormalized,
      status: s.status,
      montoUsd: s.montoUsd,
      newUid: s.patch ? s.patch.uid : ADMIN_UID,
      newUserId: s.patch ? s.patch.userId : ADMIN_UID,
      targetEmail: s.targetEmail ?? null,
    })),
  };

  console.log(JSON.stringify(report, null, 2));
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Error en fixWhatsappAdminOrders:', err);
    process.exit(1);
  });
