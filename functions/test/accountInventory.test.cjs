const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Timestamp } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------------
// In-memory Firestore mock supporting batch, where, get, set, update, delete
// ---------------------------------------------------------------------------
const store = new Map();
let autoIdCounter = 0;

function clone(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Timestamp) return new Timestamp(value.seconds, value.nanoseconds);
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
    out[key] = clone(value);
  }
  return out;
}

function getByPath(obj, fieldPath) {
  return fieldPath.split('.').reduce((acc, part) => (acc ? acc[part] : undefined), obj);
}

function makeSnap(docPath) {
  const id = docPath.split('/').pop();
  if (!store.has(docPath)) {
    return { id, exists: false, ref: makeDocRef(docPath), data: () => undefined };
  }
  const raw = store.get(docPath);
  return { id, exists: true, ref: makeDocRef(docPath), data: () => clone(raw) };
}

function makeDocRef(docPath) {
  return {
    id: docPath.split('/').pop(),
    path: docPath,
    get: async () => makeSnap(docPath),
    set: async (data, options) => {
      const existing = store.get(docPath);
      store.set(docPath, options && options.merge ? deepMerge(existing || {}, data) : clone(data));
    },
    update: async (data) => {
      const existing = store.get(docPath);
      if (!existing) throw new Error(`Document does not exist: ${docPath}`);
      store.set(docPath, deepMerge(existing, data));
    },
    delete: async () => {
      store.delete(docPath);
    },
  };
}

function makeQuery(colPath, filters = []) {
  const exec = async () => {
    const prefix = `${colPath}/`;
    const docs = [];
    for (const [k, v] of store.entries()) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest.includes('/')) continue;
      const matches = filters.every(({ field, op, value }) => {
        const docVal = getByPath(v, field);
        if (op === '==') return docVal === value;
        return false;
      });
      if (matches) {
        docs.push({
          id: rest,
          exists: true,
          ref: makeDocRef(k),
          data: () => clone(v),
        });
      }
    }
    return { empty: docs.length === 0, size: docs.length, docs };
  };
  return {
    where: (field, op, value) => makeQuery(colPath, [...filters, { field, op, value }]),
    get: exec,
  };
}

function makeCollectionRef(colPath) {
  return {
    ...makeQuery(colPath),
    doc: (id) => makeDocRef(`${colPath}/${id || `auto_${++autoIdCounter}`}`),
  };
}

const mockDb = {
  collection: (name) => makeCollectionRef(name),
  batch: () => {
    const ops = [];
    return {
      set: (ref, data, opts) => ops.push(() => ref.set(data, opts)),
      update: (ref, data) => ops.push(() => ref.update(data)),
      delete: (ref) => ops.push(() => ref.delete()),
      commit: async () => {
        for (const op of ops) await op();
      },
    };
  },
};

function stubModule(relPath, exportsObj) {
  const resolved = require.resolve(path.resolve(__dirname, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}

stubModule('../lib/config/firebase.js', {
  db: mockDb,
  COLLECTIONS: { accountInventory: 'accountInventory' },
  accountInventory: () => mockDb.collection('accountInventory'),
  now: () => Timestamp.now(),
  Timestamp,
});

const inv = require('../lib/services/accountInventory.js');

test.beforeEach(() => {
  store.clear();
  autoIdCounter = 0;
});

test('1) Permite guardar el mismo correo en servicios distintos y bloquea duplicado exacto (servicio + correo)', async () => {
  const first = await inv.createInventoryAccounts({
    serviceName: 'Muse IA',
    email: 'Layan@Correo.com',
    password: 'ClaveMuse1',
    assignedTo: 'Mía',
    notes: '1B tokens',
    items: [
      {
        email: 'Layan@Correo.com',
        password: 'ClaveMuse1',
        assignedTo: 'Mía',
        notes: '1B tokens',
      },
    ],
    createdBy: 'admin@test.com',
  });
  assert.equal(first.createdCount, 1);
  assert.equal(first.created[0].email, 'layan@correo.com');
  assert.equal(first.created[0].serviceName, 'Muse IA');
  assert.equal(first.created[0].assignedTo, 'Mía');
  assert.equal(first.created[0].status, 'available');

  // Mismo correo en Netflix SÍ debe permitirse
  const netflix = await inv.createInventoryAccounts({
    serviceName: 'Netflix',
    items: [{ email: 'layan@correo.com', password: 'ClaveNetflix1', status: 'in_use' }],
    createdBy: 'admin@test.com',
  });
  assert.equal(netflix.createdCount, 1);
  assert.equal(netflix.created[0].serviceName, 'Netflix');
  assert.equal(netflix.created[0].status, 'in_use');

  // Mismo correo en "muse ia" (case-insensitive) debe bloquearse como duplicado
  const dup = await inv.createInventoryAccounts({
    serviceName: 'muse ia',
    items: [{ email: 'LAYAN@correo.com', password: 'OtraClave' }],
    createdBy: 'admin@test.com',
  });
  assert.equal(dup.createdCount, 0);
  assert.equal(dup.skippedDuplicates.length, 1);

  // Si se marca disabled la primera, vuelve a permitirse
  await inv.updateInventoryAccount(first.created[0].id, { status: 'disabled' });
  const afterDisabled = await inv.createInventoryAccounts({
    serviceName: 'Muse IA',
    items: [{ email: 'layan@correo.com', password: 'NuevaClaveMuse' }],
    createdBy: 'admin@test.com',
  });
  assert.equal(afterDisabled.createdCount, 1);
});

test('2) Carga masiva multiservicio soporta :, | y , con clave de correo y notas', async () => {
  const res = await inv.createInventoryAccounts({
    serviceName: 'Disney+',
    assignedTo: 'Stock libre',
    notes: 'Renovar día 15',
    rawText: [
      '# comentario ignorado',
      'a@correo.com:Clave1:CorreoClave1',
      'a@correo.com:DuplicadoEnLote',
      'b@correo.com|Clave2',
      'c@correo.com,Clave3,CorreoClave3,PIN 4455',
      'sin-arroba:ClaveMal',
      'sinclave@correo.com:',
    ].join('\n'),
    createdBy: 'admin@test.com',
  });

  assert.equal(res.createdCount, 3);
  assert.equal(res.skippedDuplicates.length, 1);
  assert.equal(res.invalid.length, 2);

  const c = res.created.find((x) => x.email === 'c@correo.com');
  assert.equal(c.serviceName, 'Disney+');
  assert.equal(c.emailPassword, 'CorreoClave3');
  assert.equal(c.assignedTo, 'Stock libre');
  assert.equal(c.notes, 'PIN 4455');
});

test('3) Compatibilidad histórica: sin serviceName -> Muse IA, delivered -> in_use, edición y borrado libres', async () => {
  const ts = Timestamp.fromMillis(Date.now() - 10_000);
  await makeDocRef('accountInventory/legacy_1').set({
    productId: 'ia-cuenta-muse-incluido',
    email: 'vieja@muse.com',
    password: 'OldPass',
    emailPassword: 'OldMailPass',
    notes: 'Entregada antes',
    status: 'delivered',
    orderId: 'ord_1',
    orderCode: 'RF-LEGACY',
    deliveredAt: ts,
    createdAt: ts,
    updatedAt: ts,
    createdBy: 'admin@test.com',
  });

  const listed = await inv.listInventory({});
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].serviceName, 'Muse IA');
  assert.equal(listed.items[0].status, 'in_use');
  assert.equal(listed.items[0].wasDelivered, true);
  assert.equal(listed.items[0].orderCode, 'RF-LEGACY');
  assert.deepEqual(listed.kpis, { total: 1, available: 0, inUse: 1, disabled: 0 });

  // Edición libre de todos los campos incluso en registro histórico delivered
  const updated = await inv.updateInventoryAccount('legacy_1', {
    serviceName: 'HBO Max',
    email: 'renovada@hbo.com',
    password: 'NewPass',
    emailPassword: null,
    assignedTo: 'Cliente VIP',
    notes: 'Perfil 2',
    status: 'available',
  });
  assert.equal(updated.serviceName, 'HBO Max');
  assert.equal(updated.email, 'renovada@hbo.com');
  assert.equal(updated.password, 'NewPass');
  assert.equal(updated.emailPassword, null);
  assert.equal(updated.assignedTo, 'Cliente VIP');
  assert.equal(updated.notes, 'Perfil 2');
  assert.equal(updated.status, 'available');

  // Borrado libre
  await inv.deleteInventoryAccount('legacy_1');
  assert.equal(store.has('accountInventory/legacy_1'), false);
});

test('4) Filtros por serviceName, status y búsqueda q devuelven KPIs globales y servicios', async () => {
  await inv.createInventoryAccounts({
    serviceName: 'Netflix',
    items: [
      { email: 'n1@mail.com', password: 'p1', assignedTo: 'Mía', notes: 'Perfil principal', status: 'in_use' },
      { email: 'n2@mail.com', password: 'p2', assignedTo: 'Stock libre', notes: 'PIN 1234', status: 'available' },
    ],
    createdBy: 'admin@test.com',
  });
  await inv.createInventoryAccounts({
    serviceName: 'Muse IA',
    items: [{ email: 'm1@mail.com', password: 'p3', notes: '1B tokens', status: 'disabled' }],
    createdBy: 'admin@test.com',
  });

  const bySvc = await inv.listInventory({ serviceName: 'netflix' });
  assert.equal(bySvc.items.length, 2);
  assert.deepEqual(bySvc.kpis, { total: 3, available: 1, inUse: 1, disabled: 1 });
  assert.deepEqual(bySvc.services, ['Muse IA', 'Netflix']);

  const byQ = await inv.listInventory({ q: 'principal' });
  assert.equal(byQ.items.length, 1);
  assert.equal(byQ.items[0].email, 'n1@mail.com');

  const byAssigned = await inv.listInventory({ q: 'mía' });
  assert.equal(byAssigned.items.length, 1);
  assert.equal(byAssigned.items[0].email, 'n1@mail.com');

  const byStatus = await inv.listInventory({ status: 'in_use' });
  assert.equal(byStatus.items.length, 1);
  assert.equal(byStatus.items[0].email, 'n1@mail.com');
});

test('5) Desconexión total: orders.ts no entrega cuentas ni public.routes.ts expone availableStock', () => {
  const ordersSrc = fs.readFileSync(path.resolve(__dirname, '../src/services/orders.ts'), 'utf8');
  const publicSrc = fs.readFileSync(path.resolve(__dirname, '../src/routes/public.routes.ts'), 'utf8');
  const invSrc = fs.readFileSync(path.resolve(__dirname, '../src/services/accountInventory.ts'), 'utf8');
  const pkgCardSrc = fs.readFileSync(
    path.resolve(__dirname, '../../web/src/features/catalog/PackageCard.tsx'),
    'utf8'
  );
  const rulesSrc = fs.readFileSync(path.resolve(__dirname, '../../firestore.rules'), 'utf8');

  assert.doesNotMatch(ordersSrc, /claimAndDeliverAccount/);
  assert.doesNotMatch(ordersSrc, /alertOutOfStockMuse/);
  assert.doesNotMatch(ordersSrc, /accountInventory/);

  assert.doesNotMatch(publicSrc, /accountInventory/);
  assert.doesNotMatch(publicSrc, /availableStock/);

  assert.doesNotMatch(invSrc, /claimAndDeliverAccount/);
  assert.doesNotMatch(invSrc, /alertOutOfStockMuse/);

  assert.doesNotMatch(pkgCardSrc, /availableStock/);
  assert.doesNotMatch(pkgCardSrc, /Instantánea/);

  assert.match(rulesSrc, /match \/accountInventory\/\{docId\}\s*\{\s*allow read, write: if false;\s*\}/);
});
