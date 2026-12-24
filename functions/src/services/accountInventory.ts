/** Inventario de cuentas para entrega instantánea (ej. Muse IA). */
import { accountInventory, db, now, orders } from '../config/firebase';
import { failedPrecondition, invalidArgument, notFound } from '../lib/errors';
import { todayCaracasKey } from './bcvRates';
import * as adminAlerts from './adminAlerts';
import * as notifications from './notifications';
import { addEvent } from './orderEvents';
import { sendOrderEmail } from './orderEmails';
import type {
  AccountInventoryItem,
  AccountInventoryStatus,
  DeliveredAccount,
  Order,
} from '../types/models';

export const INSTANT_INVENTORY_PRODUCT_ID = 'ia-cuenta-muse-incluido';
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isInstantInventoryProduct(productId: string | null | undefined): boolean {
  return productId === INSTANT_INVENTORY_PRODUCT_ID;
}

export function normalizeAccountEmail(raw: string): string {
  return String(raw ?? '').trim().toLowerCase();
}

export interface ParsedAccountInput {
  email: string;
  password: string;
  emailPassword?: string | null;
  notes?: string | null;
}

/**
 * Parsea carga masiva línea por línea aceptando:
 * - `correo:clave`
 * - `correo:clave:claveCorreo`
 * - `correo|clave|claveCorreo` o separado por `,`
 */
export function parseBulkAccountsText(
  rawText: string,
  defaultNotes?: string | null
): { valid: ParsedAccountInput[]; invalid: Array<{ line: string; reason: string }> } {
  const valid: ParsedAccountInput[] = [];
  const invalid: Array<{ line: string; reason: string }> = [];
  const lines = String(rawText ?? '').split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    let sep = ':';
    if (line.includes('|')) sep = '|';
    else if (line.includes(',')) sep = ',';

    const parts = line.split(sep).map((p) => p.trim());
    const email = normalizeAccountEmail(parts[0] ?? '');
    const password = (parts[1] ?? '').trim();
    const emailPassword = (parts[2] ?? '').trim() || null;
    const lineNotes = (parts[3] ?? '').trim() || (defaultNotes?.trim() || null);

    if (!EMAIL_REGEX.test(email)) {
      invalid.push({ line, reason: 'Correo electrónico inválido.' });
      continue;
    }
    if (!password) {
      invalid.push({ line, reason: 'Falta la contraseña de la cuenta.' });
      continue;
    }
    valid.push({ email, password, emailPassword, notes: lineNotes });
  }

  return { valid, invalid };
}

/** Devuelve SOLO el entero de cuentas disponibles (nunca credenciales). */
export async function getAvailableStockCount(productId = INSTANT_INVENTORY_PRODUCT_ID): Promise<number> {
  try {
    const snap = await accountInventory()
      .where('productId', '==', productId)
      .where('status', '==', 'available')
      .count()
      .get();
    return Number(snap.data().count ?? 0);
  } catch {
    // Fallback por si el entorno de test/mock no implementa count()
    const snap = await accountInventory()
      .where('productId', '==', productId)
      .where('status', '==', 'available')
      .get();
    return snap.docs.length;
  }
}

export interface InventoryDeliveryOutcome {
  delivered: boolean;
  alreadyDelivered: boolean;
  outOfStock: boolean;
  account: DeliveredAccount | null;
}

/**
 * Reclama atómicamente 1 cuenta disponible (FIFO por `createdAt` ascendente) y la
 * entrega en la orden dentro de la misma transacción de Firestore.
 *
 * - Idempotente: si la orden ya tiene `deliveredAccount`, NO consume otra cuenta.
 * - Fail-safe: si el stock está en 0, NO falla la orden pagada; el llamador
 *   debe pasarla a `awaiting_manual` con alerta crítica.
 */
export async function claimAndDeliverAccount(orderId: string): Promise<InventoryDeliveryOutcome> {
  const ts = now();

  const txResult = await db.runTransaction(async (tx) => {
    const orderRef = orders().doc(orderId);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) throw notFound('Orden no encontrada.');
    const order = { id: orderSnap.id, ...orderSnap.data() } as Order;

    if (order.deliveredAccount && order.deliveredAccount.email) {
      return {
        delivered: true,
        alreadyDelivered: true,
        outOfStock: false,
        account: order.deliveredAccount,
        order,
      };
    }

    const availableQuery = accountInventory()
      .where('productId', '==', order.productId)
      .where('status', '==', 'available')
      .orderBy('createdAt', 'asc')
      .limit(1);

    const invSnap = await tx.get(availableQuery);
    if (invSnap.empty || !invSnap.docs || invSnap.docs.length === 0) {
      return {
        delivered: false,
        alreadyDelivered: false,
        outOfStock: true,
        account: null,
        order,
      };
    }

    const invDoc = invSnap.docs[0];
    const invData = invDoc.data() as AccountInventoryItem;
    const deliveredAccount: DeliveredAccount = {
      email: invData.email,
      password: invData.password,
      emailPassword: invData.emailPassword ?? null,
      notes: invData.notes ?? null,
      deliveredAt: ts,
    };

    tx.update(invDoc.ref, {
      status: 'delivered',
      orderId,
      orderCode: order.code,
      deliveredAt: ts,
      updatedAt: ts,
    });

    tx.update(orderRef, {
      status: 'completed',
      fulfillment: 'instant_inventory',
      deliveredAccount,
      whatsappUrl: null,
      completedAt: ts,
      updatedAt: ts,
    });

    return {
      delivered: true,
      alreadyDelivered: false,
      outOfStock: false,
      account: deliveredAccount,
      order,
    };
  });

  if (txResult.delivered && !txResult.alreadyDelivered) {
    await Promise.all([
      addEvent({
        orderId,
        type: 'completed',
        message: 'Cuenta entregada instantáneamente desde el inventario.',
        status: 'completed',
      }),
      sendOrderEmail('delivered', orderId).catch(() => {}),
      notifications.notify({
        uid: txResult.order.uid,
        title: '¡Tu cuenta de Muse IA está lista! ⚡',
        body: `Orden ${txResult.order.code}: ya puedes ver tu correo y contraseña en el detalle de la orden.`,
        type: 'order',
        link: `/orden/${orderId}`,
      }).catch(() => {}),
    ]);
  }

  return {
    delivered: txResult.delivered,
    alreadyDelivered: txResult.alreadyDelivered,
    outOfStock: txResult.outOfStock,
    account: txResult.account,
  };
}

export async function alertOutOfStockMuse(order: Pick<Order, 'id' | 'code' | 'productName'>): Promise<void> {
  await adminAlerts.alert({
    kind: 'manual_order',
    severity: 'critical',
    title: `🚨 Stock agotado · Muse IA ($2.50) · ${order.code}`,
    body: `La orden ${order.code} (${order.productName}) fue pagada pero el inventario de cuentas llegó a 0. Pasó a entrega manual (awaiting_manual) con enlace a WhatsApp.`,
    link: `/admin/ordenes/${order.id}`,
    data: {
      code: order.code,
      productId: INSTANT_INVENTORY_PRODUCT_ID,
      reason: 'inventory_out_of_stock',
    },
  });
}

// ---------------------------------------------------------------------------
// CRUD Admin
// ---------------------------------------------------------------------------

export interface ListInventoryOptions {
  status?: AccountInventoryStatus;
  productId?: string;
  search?: string;
  limit?: number;
}

export async function listInventory(options: ListInventoryOptions = {}) {
  const productIdFilter = options.productId?.trim() || null;
  const statusFilter = options.status ?? null;
  const searchTerm = options.search?.trim().toLowerCase() || null;
  const limitCount = Math.max(1, Math.min(200, options.limit ?? 100));

  const snap = await accountInventory().get();
  const all = snap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }) as AccountInventoryItem)
    .filter((item) => !productIdFilter || item.productId === productIdFilter)
    .sort((a, b) => {
      const am = typeof a.createdAt?.toMillis === 'function' ? a.createdAt.toMillis() : 0;
      const bm = typeof b.createdAt?.toMillis === 'function' ? b.createdAt.toMillis() : 0;
      return bm - am;
    });

  const todayKey = todayCaracasKey();
  let available = 0;
  let deliveredTotal = 0;
  let deliveredToday = 0;
  let disabled = 0;

  for (const item of all) {
    if (item.status === 'available') available += 1;
    else if (item.status === 'disabled') disabled += 1;
    else if (item.status === 'delivered') {
      deliveredTotal += 1;
      if (item.deliveredAt && typeof item.deliveredAt.toMillis === 'function') {
        const dKey = todayCaracasKey(new Date(item.deliveredAt.toMillis()));
        if (dKey === todayKey) deliveredToday += 1;
      }
    }
  }

  const filtered = all
    .filter((item) => (!statusFilter ? true : item.status === statusFilter))
    .filter((item) => {
      if (!searchTerm) return true;
      return (
        item.email.toLowerCase().includes(searchTerm) ||
        (item.orderCode ?? '').toLowerCase().includes(searchTerm) ||
        (item.notes ?? '').toLowerCase().includes(searchTerm)
      );
    })
    .slice(0, limitCount);

  return {
    items: filtered,
    kpis: { available, deliveredTotal, deliveredToday, disabled, total: all.length },
  };
}

export async function createInventoryAccounts(input: {
  productId?: string;
  serviceName?: string;
  items?: ParsedAccountInput[];
  rawText?: string;
  notes?: string | null;
  createdBy: string | null;
}) {
  const productId = input.productId?.trim() || INSTANT_INVENTORY_PRODUCT_ID;
  const serviceName = input.serviceName?.trim() || 'Muse IA';

  const candidates: ParsedAccountInput[] = [];
  const invalid: Array<{ line: string; reason: string }> = [];

  if (Array.isArray(input.items) && input.items.length > 0) {
    for (const row of input.items) {
      const email = normalizeAccountEmail(row.email);
      const password = String(row.password ?? '').trim();
      const emailPassword = String(row.emailPassword ?? '').trim() || null;
      const notes = String(row.notes ?? input.notes ?? '').trim() || null;
      if (!EMAIL_REGEX.test(email)) {
        invalid.push({ line: row.email, reason: 'Correo electrónico inválido.' });
        continue;
      }
      if (!password) {
        invalid.push({ line: row.email, reason: 'Falta la contraseña de la cuenta.' });
        continue;
      }
      candidates.push({ email, password, emailPassword, notes });
    }
  }

  if (input.rawText && input.rawText.trim()) {
    const parsed = parseBulkAccountsText(input.rawText, input.notes);
    candidates.push(...parsed.valid);
    invalid.push(...parsed.invalid);
  }

  if (candidates.length === 0 && invalid.length === 0) {
    throw invalidArgument('No se enviaron cuentas para agregar.');
  }

  // Anti-duplicados contra cuentas `available` o `delivered` existentes
  const existingSnap = await accountInventory().get();
  const blockedEmails = new Set<string>();
  for (const doc of existingSnap.docs) {
    const data = doc.data() as AccountInventoryItem;
    if (data.status === 'available' || data.status === 'delivered') {
      blockedEmails.add(normalizeAccountEmail(data.email));
    }
  }

  const created: AccountInventoryItem[] = [];
  const skippedDuplicates: Array<{ email: string; reason: string }> = [];
  const seenInBatch = new Set<string>();
  const ts = now();

  const batch = db.batch();
  for (const item of candidates) {
    if (blockedEmails.has(item.email) || seenInBatch.has(item.email)) {
      skippedDuplicates.push({
        email: item.email,
        reason: seenInBatch.has(item.email)
          ? 'Correo duplicado en este mismo envío.'
          : 'Ya existe en el inventario (disponible o entregada).',
      });
      continue;
    }
    seenInBatch.add(item.email);
    const ref = accountInventory().doc();
    const record: Omit<AccountInventoryItem, 'id'> = {
      productId,
      serviceName,
      email: item.email,
      password: item.password,
      emailPassword: item.emailPassword ?? null,
      notes: item.notes ?? null,
      status: 'available',
      orderId: null,
      orderCode: null,
      deliveredAt: null,
      createdAt: ts,
      updatedAt: ts,
      createdBy: input.createdBy,
    };
    batch.set(ref, record);
    created.push({ id: ref.id, ...record });
  }

  if (created.length > 0) {
    await batch.commit();
  }

  return {
    createdCount: created.length,
    created,
    skippedDuplicates,
    invalid,
  };
}

export async function updateInventoryAccount(
  id: string,
  patch: {
    email?: string;
    password?: string;
    emailPassword?: string | null;
    notes?: string | null;
    status?: 'available' | 'disabled';
  }
) {
  const ref = accountInventory().doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw notFound('Cuenta no encontrada.');
  const current = { id: snap.id, ...snap.data() } as AccountInventoryItem;

  if (current.status === 'delivered') {
    throw failedPrecondition('No se puede editar una cuenta que ya fue entregada.');
  }

  const nextEmail = patch.email !== undefined ? normalizeAccountEmail(patch.email) : current.email;
  if (!EMAIL_REGEX.test(nextEmail)) {
    throw invalidArgument('Correo electrónico inválido.');
  }

  if (nextEmail !== current.email) {
    const dupSnap = await accountInventory().where('email', '==', nextEmail).get();
    const hasActiveDup = dupSnap.docs.some((doc) => {
      if (doc.id === id) return false;
      const d = doc.data() as AccountInventoryItem;
      return d.status === 'available' || d.status === 'delivered';
    });
    if (hasActiveDup) {
      throw failedPrecondition('Ya existe otra cuenta activa o entregada con ese correo.');
    }
  }

  const updates: Partial<AccountInventoryItem> = {
    email: nextEmail,
    updatedAt: now(),
  };
  if (patch.password !== undefined) {
    const clean = patch.password.trim();
    if (!clean) throw invalidArgument('La contraseña no puede estar vacía.');
    updates.password = clean;
  }
  if (patch.emailPassword !== undefined) {
    updates.emailPassword = patch.emailPassword?.trim() || null;
  }
  if (patch.notes !== undefined) {
    updates.notes = patch.notes?.trim() || null;
  }
  if (patch.status !== undefined) {
    updates.status = patch.status;
  }

  await ref.update(updates);
  return { ...current, ...updates };
}

export async function deleteInventoryAccount(id: string): Promise<void> {
  const ref = accountInventory().doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw notFound('Cuenta no encontrada.');
  const current = snap.data() as AccountInventoryItem;
  if (current.status === 'delivered') {
    throw failedPrecondition(
      'No puedes eliminar una cuenta ya entregada para preservar la auditoría de la orden.'
    );
  }
  await ref.delete();
}
