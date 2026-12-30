const test = require('node:test');
const assert = require('node:assert/strict');
const { Timestamp } = require('firebase-admin/firestore');

const {
  sanitizeAuthorName,
  publicReviewId,
  invalidatePublicReviewsCache,
  getOrderReviewState,
  submitOrderReview,
  listPublicReviews,
  listAdminReviews,
  moderateReview,
  setFeedbackRead,
} = require('../lib/services/reviews');

function makeDocSnap(id, data) {
  return {
    id,
    exists: data !== undefined && data !== null,
    data: () => (data ? { ...data } : undefined),
  };
}

function makeFakeFirestore(seed = {}) {
  const collections = new Map();

  function ensureCol(name) {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  }

  for (const [colName, docs] of Object.entries(seed)) {
    const col = ensureCol(colName);
    for (const [id, data] of Object.entries(docs)) {
      col.set(id, { ...data });
    }
  }

  function toComparable(v) {
    if (v && typeof v.toMillis === 'function') return v.toMillis();
    if (v instanceof Date) return v.getTime();
    return v;
  }

  function makeQuery(name, filters = [], sorts = []) {
    return {
      where(field, op, value) {
        return makeQuery(name, [...filters, { field, op, value }], sorts);
      },
      orderBy(field, direction = 'asc') {
        return makeQuery(name, filters, [...sorts, { field, direction }]);
      },
      limit() {
        return this;
      },
      async get() {
        const col = ensureCol(name);
        const docs = [];
        for (const [id, data] of col.entries()) {
          const ok = filters.every((f) => {
            if (f.op === '==') return data[f.field] === f.value;
            return false;
          });
          if (ok) docs.push(makeDocSnap(id, data));
        }
        if (sorts.length > 0) {
          docs.sort((a, b) => {
            for (const s of sorts) {
              const av = toComparable(a.data()[s.field]);
              const bv = toComparable(b.data()[s.field]);
              if (av === bv) continue;
              const cmp = av < bv ? -1 : 1;
              return s.direction === 'desc' ? -cmp : cmp;
            }
            return 0;
          });
        }
        return { empty: docs.length === 0, docs };
      },
    };
  }

  const firestore = {
    _dump(name) {
      return Object.fromEntries(ensureCol(name).entries());
    },
    collection(name) {
      const q = makeQuery(name);
      return {
        ...q,
        doc(id) {
          return {
            async get() {
              const col = ensureCol(name);
              return makeDocSnap(id, col.get(id));
            },
            async set(data) {
              ensureCol(name).set(id, { ...data });
            },
            async update(patch) {
              const col = ensureCol(name);
              const existing = col.get(id);
              if (!existing) throw new Error(`Doc ${name}/${id} missing`);
              col.set(id, { ...existing, ...patch });
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        async get(ref) {
          return ref.get();
        },
        set(ref, data) {
          return ref.set(data);
        },
        update(ref, patch) {
          return ref.update(patch);
        },
      };
      return fn(tx);
    },
  };

  return firestore;
}

function makeDeps(seed = {}, startMs = Date.parse('2026-12-30T10:00:00.000Z')) {
  let tick = 0;
  return {
    firestore: makeFakeFirestore(seed),
    clock: () => Timestamp.fromMillis(startMs + tick++ * 1000),
  };
}

test('sanitizeAuthorName oculta correos, dominios y teléfonos', () => {
  assert.equal(sanitizeAuthorName('juan@gmail.com'), 'Cliente verificado');
  assert.equal(sanitizeAuthorName('+58 412 1234567'), 'Cliente verificado');
  assert.equal(sanitizeAuthorName('  '), 'Cliente verificado');
  assert.equal(sanitizeAuthorName('María López'), 'María López');
  assert.equal(sanitizeAuthorName('Pedro 04141234567'), 'Pedro');
  assert.equal(sanitizeAuthorName('Ana test@mail.com'), 'Cliente verificado');
});

test('rechaza órdenes inexistentes, de otro usuario o no completadas', async () => {
  invalidatePublicReviewsCache();
  const deps = makeDeps({
    orders: {
      'ord-pending': {
        uid: 'u1',
        code: 'RF-001',
        status: 'verifying',
        gameName: 'Free Fire',
        productName: '100 Diamantes',
      },
      'ord-other': {
        uid: 'u2',
        code: 'RF-002',
        status: 'completed',
        gameName: 'Free Fire',
        productName: '100 Diamantes',
      },
    },
  });

  await assert.rejects(
    () => submitOrderReview('ord-missing', { uid: 'u1' }, { rating: 5 }, deps),
    (err) => err.code === 'not_found'
  );
  await assert.rejects(
    () => submitOrderReview('ord-other', { uid: 'u1' }, { rating: 5 }, deps),
    (err) => err.code === 'forbidden'
  );
  await assert.rejects(
    () => getOrderReviewState('ord-other', 'u1', deps),
    (err) => err.code === 'forbidden'
  );
  await assert.rejects(
    () => submitOrderReview('ord-pending', { uid: 'u1' }, { rating: 5 }, deps),
    (err) => err.code === 'failed_precondition'
  );
  await assert.rejects(
    () => submitOrderReview('ord-other', { uid: 'u2' }, { comment: 'Sin rating' }, deps),
    (err) => err.code === 'invalid_argument'
  );
});

test('garantiza 1 reseña pública por userId y separa sugerencias privadas por orderId', async () => {
  invalidatePublicReviewsCache();
  const deps = makeDeps({
    orders: {
      'ord-1': {
        uid: 'uid-alice',
        code: 'RF-ALICE1',
        status: 'completed',
        gameName: 'Free Fire',
        productName: '100 Diamantes',
        user: { displayName: 'alice@gmail.com' },
      },
      'ord-2': {
        uid: 'uid-alice',
        code: 'RF-ALICE2',
        status: 'completed',
        gameName: 'Roblox',
        productName: '400 Robux',
        user: { displayName: 'Alice M.' },
      },
    },
  });

  await submitOrderReview(
    'ord-1',
    { uid: 'uid-alice', email: 'alice@gmail.com' },
    { rating: 4, comment: 'Rápida entrega', privateFeedback: 'Sugerencia 1' },
    deps
  );

  await submitOrderReview(
    'ord-2',
    { uid: 'uid-alice', name: 'Alice Actual', email: 'alice@gmail.com' },
    { rating: 5, comment: '¡Excelente la segunda compra!', privateFeedback: 'Sugerencia 2' },
    deps
  );

  const reviewsDump = deps.firestore._dump('reviews');
  const feedbackDump = deps.firestore._dump('order_feedback');

  assert.equal(Object.keys(reviewsDump).length, 1);
  assert.ok(reviewsDump['uid-alice']);
  assert.equal(reviewsDump['uid-alice'].rating, 5);
  assert.equal(reviewsDump['uid-alice'].comment, '¡Excelente la segunda compra!');
  assert.equal(reviewsDump['uid-alice'].authorName, 'Alice Actual');

  assert.equal(Object.keys(feedbackDump).length, 2);
  assert.equal(feedbackDump['ord-1'].message, 'Sugerencia 1');
  assert.equal(feedbackDump['ord-2'].message, 'Sugerencia 2');

  const pub = await listPublicReviews({}, deps);
  assert.equal(pub.stats.totalReviews, 1);
  assert.equal(pub.stats.averageRating, 5);
  assert.deepEqual(pub.stats.distribution, { 5: 1, 4: 0, 3: 0, 2: 0, 1: 0 });
  assert.equal(pub.items.length, 1);

  const item = pub.items[0];
  assert.equal(item.id, publicReviewId('uid-alice'));
  assert.equal('userId' in item, false);
  assert.equal('orderCode' in item, false);
  assert.equal('lastOrderCode' in item, false);
  assert.equal('lastOrderId' in item, false);
  assert.equal('email' in item, false);
  assert.equal('phone' in item, false);
  assert.equal('hiddenByAdmin' in item, false);
  assert.equal('orderFeedback' in pub, false);
  assert.equal(item.authorName, 'Alice Actual');
  assert.equal(item.verifiedPurchase, true);
});

test('moderación admin oculta reseña, edición NO la desoculta sola y gestiona sugerencias', async () => {
  invalidatePublicReviewsCache();
  const deps = makeDeps({
    orders: {
      'ord-a': {
        uid: 'u-bad',
        code: 'RF-BAD1',
        status: 'completed',
        gameName: 'MLBB',
        productName: '86 Diamantes',
        user: { displayName: 'Usuario X' },
      },
      'ord-b': {
        uid: 'u-good',
        code: 'RF-GOOD1',
        status: 'completed',
        gameName: 'Free Fire',
        productName: '310 Diamantes',
        user: { displayName: 'carlos@correo.com' },
      },
    },
  });

  await submitOrderReview(
    'ord-a',
    { uid: 'u-bad' },
    { rating: 1, comment: 'Spam malicioso', privateFeedback: 'Queja interna' },
    deps
  );
  await submitOrderReview(
    'ord-b',
    { uid: 'u-good', email: 'carlos@correo.com' },
    { rating: 5, comment: 'Todo perfecto' },
    deps
  );

  // Antes de moderar hay 2 visibles
  let pub = await listPublicReviews({}, deps);
  assert.equal(pub.stats.totalReviews, 2);
  assert.equal(pub.stats.averageRating, 3);
  assert.equal(pub.items.some((r) => r.authorName.includes('@')), false);

  // Admin oculta la reseña maliciosa
  const mod = await moderateReview(
    'u-bad',
    { hiddenByAdmin: true, hiddenReason: 'Spam' },
    deps
  );
  assert.equal(mod.hiddenByAdmin, true);

  // Público excluye inmediatamente la oculta (caché invalidada)
  pub = await listPublicReviews({}, deps);
  assert.equal(pub.stats.totalReviews, 1);
  assert.equal(pub.stats.averageRating, 5);
  assert.equal(pub.items.length, 1);
  assert.equal(pub.items[0].comment, 'Todo perfecto');

  // El usuario oculto edita su reseña: debe seguir oculta
  await submitOrderReview(
    'ord-a',
    { uid: 'u-bad' },
    { rating: 5, comment: 'Intento auto-desocultar' },
    deps
  );
  const state = await getOrderReviewState('ord-a', 'u-bad', deps);
  assert.equal(state.myReview.rating, 5);
  assert.equal('hiddenByAdmin' in state.myReview, false);

  pub = await listPublicReviews({}, deps);
  assert.equal(pub.stats.totalReviews, 1);

  // Admin ve conteos y marca sugerencia como leída
  let admin = await listAdminReviews({ tab: 'reviews', visibility: 'hidden' }, deps);
  assert.deepEqual(admin.counts, { totalPublic: 1, totalHidden: 1, unreadSuggestions: 1 });
  assert.equal(admin.items.length, 1);
  assert.equal(admin.items[0].userId, 'u-bad');

  await setFeedbackRead('ord-a', true, deps);
  admin = await listAdminReviews({ tab: 'suggestions', onlyUnread: true }, deps);
  assert.equal(admin.counts.unreadSuggestions, 0);
  assert.equal(admin.items.length, 0);

  // Admin vuelve a mostrar la reseña
  await moderateReview('u-bad', { hiddenByAdmin: false }, deps);
  pub = await listPublicReviews({}, deps);
  assert.equal(pub.stats.totalReviews, 2);
});
