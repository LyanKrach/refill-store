const test = require('node:test');
const assert = require('node:assert/strict');
const { Timestamp } = require('firebase-admin/firestore');

const {
  DIRECT_SALE_SOURCE,
  normalizeReferenceDigits,
  normalizeVenezuelanPhoneLast10,
  buildVenezuelanPhoneVariants,
  computeDirectSaleFinancials,
  findReferenceConflict,
  lookupCustomer,
  checkDirectPayment,
  registerDirectSale,
} = require('../lib/services/adminPaymentVerifier');

function makeDocSnap(id, data) {
  return {
    id,
    exists: data !== undefined && data !== null,
    data: () => (data ? { ...data } : undefined),
  };
}

function makeFakeFirestore() {
  const collections = new Map();
  let seq = 0;

  function ensureCol(name) {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  }

  function matchField(docData, field, op, value) {
    const parts = field.split('.');
    let cur = docData;
    for (const p of parts) {
      if (cur == null || typeof cur !== 'object') return false;
      cur = cur[p];
    }
    if (op === '==') return cur === value;
    if (op === 'in') return Array.isArray(value) && value.includes(cur);
    return false;
  }

  function makeQuery(name, filters = []) {
    return {
      where(field, op, value) {
        return makeQuery(name, [...filters, { field, op, value }]);
      },
      limit() {
        return this;
      },
      async get() {
        const col = ensureCol(name);
        const docs = [];
        for (const [id, data] of col.entries()) {
          if (filters.every((f) => matchField(data, f.field, f.op, f.value))) {
            docs.push(makeDocSnap(id, data));
          }
        }
        return { empty: docs.length === 0, docs };
      },
    };
  }

  function makeCollection(name) {
    return {
      doc(id) {
        const docId = id || `${name}_${++seq}`;
        return {
          _col: name,
          id: docId,
          async get() {
            const col = ensureCol(name);
            return makeDocSnap(docId, col.get(docId));
          },
          async update(patch) {
            const col = ensureCol(name);
            const cur = { ...(col.get(docId) || {}) };
            for (const [k, v] of Object.entries(patch)) {
              if (k.includes('.')) {
                const [head, tail] = k.split('.');
                cur[head] = { ...(cur[head] || {}), [tail]: v };
              } else {
                cur[k] = v;
              }
            }
            col.set(docId, cur);
          },
        };
      },
      where(field, op, value) {
        return makeQuery(name, [{ field, op, value }]);
      },
    };
  }

  const db = {
    collection: (name) => makeCollection(name),
    async runTransaction(fn) {
      const staged = [];
      const tx = {
        async get(ref) {
          const col = ensureCol(ref._col);
          return makeDocSnap(ref.id, col.get(ref.id));
        },
        create(ref, data) {
          const col = ensureCol(ref._col);
          if (col.has(ref.id)) {
            throw new Error(`Already exists: ${ref._col}/${ref.id}`);
          }
          staged.push({ colName: ref._col, id: ref.id, data });
        },
        set(ref, data) {
          staged.push({ colName: ref._col, id: ref.id, data });
        },
      };
      const result = await fn(tx);
      for (const s of staged) {
        ensureCol(s.colName).set(s.id, s.data);
      }
      return result;
    },
    _dump(name) {
      return ensureCol(name);
    },
  };

  return db;
}

const FAKE_CONFIG = {
  rate: { value: 1000 },
  bank: { code: '0102', name: 'Banco de Venezuela', idNumber: 'V-32463319', phone: '04222003851' },
  binancePay: { payId: '123456789' },
};

test('1) Verificación Pabilo exitosa y bloqueo de referencia ya usada (anti-duplicado)', async () => {
  assert.equal(normalizeReferenceDigits('0085-1922-3433'), '008519223433');

  const okRes = await checkDirectPayment(
    { reference: '0085-1922-3433' },
    {
      getConfigFn: async () => FAKE_CONFIG,
      findConflictFn: async () => null,
      verifyPaymentFn: async ({ bankReference, amount }) => {
        assert.equal(bankReference, '008519223433');
        assert.equal(amount, null);
        return {
          found: true,
          isNew: true,
          reportedAmount: 3500,
          amountVerifiedByProvider: false,
          reportedDate: '2026-12-25',
          message: 'Pago verificado correctamente.',
          raw: { data: { is_new: true, id: 99123 } },
          httpStatus: 200,
        };
      },
    }
  );
  assert.equal(okRes.verified, true);
  assert.equal(okRes.alreadyUsed, false);
  assert.equal(okRes.amountBs, 3500);
  assert.equal(okRes.amountUsd, 3.5);
  assert.equal(okRes.exchangeRate, 1000);

  // Conflicto detectado en paymentRefs/orders/bankLedger
  const fakeDb = makeFakeFirestore();
  await fakeDb.runTransaction(async (tx) => {
    tx.set(fakeDb.collection('paymentRefs').doc('8519223433'), {
      orderId: 'ord_prev',
      orderCode: 'RF-PREV01',
    });
  });

  const conflict = await findReferenceConflict('008519223433', {
    paymentRefsCol: fakeDb.collection('paymentRefs'),
    ordersCol: fakeDb.collection('orders'),
    bankLedgerCol: fakeDb.collection('bankLedger'),
  });
  assert.ok(conflict);
  assert.equal(conflict.existingOrderCode, 'RF-PREV01');

  const blockedRes = await checkDirectPayment(
    { reference: '008519223433' },
    {
      getConfigFn: async () => FAKE_CONFIG,
      findConflictFn: async () => conflict,
      verifyPaymentFn: async () => {
        throw new Error('No debe llamar a Pabilo si la referencia ya está bloqueada');
      },
    }
  );
  assert.equal(blockedRes.verified, false);
  assert.equal(blockedRes.alreadyUsed, true);
  assert.equal(blockedRes.existingOrderCode, 'RF-PREV01');

  // También detecta isNew=false devuelto por Pabilo
  const reusedPabilo = await checkDirectPayment(
    { reference: '0099998888' },
    {
      getConfigFn: async () => FAKE_CONFIG,
      findConflictFn: async () => null,
      verifyPaymentFn: async () => ({
        found: true,
        isNew: false,
        reportedAmount: 2000,
        amountVerifiedByProvider: false,
        reportedDate: '2026-12-25',
        message: 'Esa referencia ya fue utilizada en otra compra.',
        raw: null,
        httpStatus: 200,
      }),
    }
  );
  assert.equal(reusedPabilo.verified, false);
  assert.equal(reusedPabilo.alreadyUsed, true);
});

test('2) Cálculo exacto de ganancia con costo en USD y con costo en Bs', () => {
  const usdCost = computeDirectSaleFinancials({
    exchangeRate: 1000,
    salePriceBs: 5000,
    costAmount: 2.5,
    costCurrency: 'USD',
  });
  assert.equal(usdCost.salePriceBs, 5000);
  assert.equal(usdCost.salePriceUsd, 5);
  assert.equal(usdCost.costUsd, 2.5);
  assert.equal(usdCost.costBs, 2500);
  assert.equal(usdCost.profitUsd, 2.5);
  assert.equal(usdCost.profitBs, 2500);
  assert.equal(usdCost.marginPct, 50);

  const bsCost = computeDirectSaleFinancials({
    exchangeRate: 1000,
    salePriceUsd: 10,
    costAmount: 6500,
    costCurrency: 'BS',
  });
  assert.equal(bsCost.salePriceBs, 10000);
  assert.equal(bsCost.salePriceUsd, 10);
  assert.equal(bsCost.costBs, 6500);
  assert.equal(bsCost.costUsd, 6.5);
  assert.equal(bsCost.profitUsd, 3.5);
  assert.equal(bsCost.profitBs, 3500);
  assert.equal(bsCost.marginPct, 35);
});

test('3) Vinculación automática por correo (case-insensitive) y teléfono venezolano + invitado', async () => {
  assert.equal(normalizeVenezuelanPhoneLast10('0412-1234567'), '4121234567');
  assert.equal(normalizeVenezuelanPhoneLast10('+58 412 1234567'), '4121234567');
  assert.equal(normalizeVenezuelanPhoneLast10('584121234567'), '4121234567');
  const vars = buildVenezuelanPhoneVariants('0412-1234567');
  assert.ok(vars.includes('+584121234567'));
  assert.ok(vars.includes('04121234567'));
  assert.ok(vars.includes('584121234567'));

  const fakeDb = makeFakeFirestore();
  await fakeDb.runTransaction(async (tx) => {
    tx.set(fakeDb.collection('users').doc('uid_ana'), {
      email: 'ana@gmail.com',
      displayName: 'Ana López',
      phone: '0412-1234567',
      phoneNormalized: '+584121234567',
    });
  });

  // Match por correo con mayúsculas
  const byEmail = await lookupCustomer(
    { email: '  ANA@Gmail.COM ' },
    {
      usersCol: fakeDb.collection('users'),
      getUserByEmail: async () => { throw new Error('no auth'); },
    }
  );
  assert.equal(byEmail.found, true);
  assert.equal(byEmail.matchedBy, 'email');
  assert.equal(byEmail.user.uid, 'uid_ana');

  // Match por teléfono en 3 formatos distintos
  for (const phone of ['0412-1234567', '+584121234567', '584121234567']) {
    const byPhone = await lookupCustomer(
      { phone },
      {
        usersCol: fakeDb.collection('users'),
        getUserByEmail: async () => { throw new Error('no auth'); },
      }
    );
    assert.equal(byPhone.found, true, `Debe matchear ${phone}`);
    assert.equal(byPhone.matchedBy, 'phone');
    assert.equal(byPhone.user.uid, 'uid_ana');
  }

  // Invitado no registrado
  const guest = await lookupCustomer(
    { email: 'nadie@correo.com', phone: '0414-0000000' },
    {
      usersCol: fakeDb.collection('users'),
      getUserByEmail: async () => { throw new Error('auth/user-not-found'); },
    }
  );
  assert.equal(guest.found, false);
  assert.equal(guest.user, null);
});

test('4) Orden creada cumple esquema de Caja / Dashboard sin doble conteo y bloquea paymentRefs', async () => {
  const fakeDb = makeFakeFirestore();
  const ledgerCalls = [];
  const statEvents = [];

  const result = await registerDirectSale(
    {
      productName: 'Gemini Advanced 1 mes',
      paymentMethod: 'pago_movil',
      paymentReference: '008520112233',
      costAmount: 1.5,
      costCurrency: 'USD',
      customerEmail: 'ana@gmail.com',
    },
    { uid: 'admin_1', email: 'admin@refill.com' },
    {
      firestore: fakeDb,
      getConfigFn: async () => FAKE_CONFIG,
      findConflictFn: async (ref) =>
        findReferenceConflict(ref, {
          paymentRefsCol: fakeDb.collection('paymentRefs'),
          ordersCol: fakeDb.collection('orders'),
          bankLedgerCol: fakeDb.collection('bankLedger'),
        }),
      verifyPaymentFn: async () => ({
        found: true,
        isNew: true,
        reportedAmount: 4500,
        amountVerifiedByProvider: false,
        reportedDate: '2026-12-25',
        message: 'OK',
        raw: { data: { is_new: true, user_bank_payment: { id: 55501 } } },
        httpStatus: 200,
      }),
      lookupCustomerFn: async () => ({
        found: true,
        matchedBy: 'email',
        user: { uid: 'uid_ana', email: 'ana@gmail.com', displayName: 'Ana López', phone: '+584121234567' },
      }),
      recordInflowFn: async (payload) => {
        ledgerCalls.push(payload);
        return { recorded: true, duplicate: false, docId: 'inflow_test', accountKey: '0102-V32463319-04222003851' };
      },
      trackEventFn: async (ev) => {
        statEvents.push(ev);
      },
      generateCodeFn: () => 'RF-DIR001',
      nowFn: () => Timestamp.fromMillis(1798219500000),
    }
  );

  // Orden oficial con campos esperados por Mis Órdenes, Dashboard y Caja
  assert.equal(result.order.code, 'RF-DIR001');
  assert.equal(result.order.uid, 'uid_ana');
  assert.equal(result.order.userId, 'uid_ana');
  assert.equal(result.order.status, 'completed');
  assert.equal(result.order.source, DIRECT_SALE_SOURCE);
  assert.equal(result.order.isManualOffCatalog, true);
  assert.equal(result.order.referencia, '008520112233');
  assert.equal(result.order.payment.reference, '008520112233');
  assert.equal(result.order.pricing.totalBs, 4500);
  assert.equal(result.order.pricing.totalUsd, 4.5);
  assert.equal(result.order.pricing.costUsd, 1.5);
  assert.equal(result.order.pricing.profitUsd, 3);
  assert.equal(result.order.directSale.profitBs, 3000);
  assert.equal(result.bankLedgerRecorded, true);

  // Bloqueo en paymentRefs (incluyendo variante canónica y pabilo_id_*)
  assert.ok(fakeDb._dump('paymentRefs').has('8520112233'));
  assert.ok(fakeDb._dump('paymentRefs').has('008520112233'));
  assert.ok(fakeDb._dump('paymentRefs').has('pabilo_id_55501'));

  // Exactamente 1 registro en bankLedger y 1 order_created + 1 order_completed en stats
  assert.equal(ledgerCalls.length, 1);
  assert.equal(ledgerCalls[0].amountBs, 4500);
  assert.equal(ledgerCalls[0].orderCode, 'RF-DIR001');
  assert.equal(statEvents.filter((e) => e.type === 'order_created').length, 1);
  assert.equal(statEvents.filter((e) => e.type === 'order_completed').length, 1);

  // Intentar registrar la misma referencia otra vez debe fallar
  await assert.rejects(
    () =>
      registerDirectSale(
        {
          productName: 'Duplicado',
          paymentMethod: 'pago_movil',
          paymentReference: '008520112233',
          salePriceBs: 4500,
        },
        { uid: 'admin_1', email: 'admin@refill.com' },
        {
          firestore: fakeDb,
          getConfigFn: async () => FAKE_CONFIG,
          findConflictFn: async (ref) =>
            findReferenceConflict(ref, {
              paymentRefsCol: fakeDb.collection('paymentRefs'),
              ordersCol: fakeDb.collection('orders'),
              bankLedgerCol: fakeDb.collection('bankLedger'),
            }),
        }
      ),
    (err) => err.code === 'already_exists'
  );

  // Venta por Binance Pay NO registra en Caja Bs (bankLedger)
  const binanceRes = await registerDirectSale(
    {
      productName: 'Gemini Binance',
      paymentMethod: 'binance',
      salePriceUsd: 5,
      costAmount: 2,
      costCurrency: 'USD',
    },
    { uid: 'admin_1', email: 'admin@refill.com' },
    {
      firestore: fakeDb,
      getConfigFn: async () => FAKE_CONFIG,
      findConflictFn: async () => null,
      lookupCustomerFn: async () => ({ found: false, matchedBy: null, user: null }),
      recordInflowFn: async () => {
        throw new Error('Binance NO debe registrar en bankLedger Bs');
      },
      trackEventFn: async () => {},
      generateCodeFn: () => 'RF-BIN001',
      nowFn: () => Timestamp.fromMillis(1798219501000),
    }
  );
  assert.equal(binanceRes.order.uid, '');
  assert.equal(binanceRes.order.userId, null);
  assert.equal(binanceRes.bankLedgerRecorded, false);
});
