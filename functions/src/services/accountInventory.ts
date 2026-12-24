/** Gestor personal privado de cuentas del administrador (acceso exclusivo vía Cloud Functions). */
import { accountInventory, db, now } from '../config/firebase';
import { failedPrecondition, invalidArgument, notFound } from '../lib/errors';
import type { AccountInventoryItem, AccountInventoryStatus } from '../types/models';

export const DEFAULT_SERVICE_NAME = 'Muse IA';

export const PRESET_SERVICE_NAMES = [
  'Muse IA',
  'Netflix',
  'Disney+',
  'HBO Max',
  'Prime Video',
  'Flujo TV',
  'Paramount+',
  'Crunchyroll',
  'Apple TV+',
] as const;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeAccountEmail(raw: string): string {
  return String(raw ?? '').trim().toLowerCase();
}

export function normalizeServiceName(raw: string | null | undefined): string {
  const clean = String(raw ?? '').trim();
  return clean || DEFAULT_SERVICE_NAME;
}

export function makeAccountCompositeKey(serviceName: string, email: string): string {
  return `${normalizeServiceName(serviceName).toLowerCase()}::${normalizeAccountEmail(email)}`;
}

function isBlockingStatus(status: AccountInventoryStatus | string | undefined): boolean {
  return status === 'available' || status === 'in_use' || status === 'delivered';
}

function normalizeStoredItem(id: string, raw: Record<string, unknown>): AccountInventoryItem {
  const data = raw as Partial<AccountInventoryItem>;
  const rawStatus = data.status;
  const wasDelivered = Boolean(data.wasDelivered || rawStatus === 'delivered');
  const status: AccountInventoryStatus =
    rawStatus === 'delivered'
      ? 'in_use'
      : rawStatus === 'in_use' || rawStatus === 'disabled' || rawStatus === 'available'
        ? rawStatus
        : 'available';

  return {
    id,
    productId: data.productId ?? null,
    serviceName: normalizeServiceName(data.serviceName),
    email: normalizeAccountEmail(data.email ?? ''),
    password: String(data.password ?? ''),
    emailPassword: data.emailPassword ?? null,
    assignedTo: data.assignedTo ?? null,
    notes: data.notes ?? null,
    status,
    wasDelivered,
    orderId: data.orderId ?? null,
    orderCode: data.orderCode ?? null,
    deliveredAt: data.deliveredAt ?? null,
    createdAt: data.createdAt as AccountInventoryItem['createdAt'],
    updatedAt: data.updatedAt as AccountInventoryItem['updatedAt'],
    createdBy: data.createdBy ?? null,
  };
}

export interface ParsedAccountInput {
  email: string;
  password: string;
  emailPassword?: string | null;
  assignedTo?: string | null;
  notes?: string | null;
  serviceName?: string;
  status?: 'available' | 'in_use' | 'disabled';
}

/**
 * Parsea carga masiva línea por línea aceptando:
 * - `correo:clave`
 * - `correo:clave:claveCorreo`
 * - `correo:clave:claveCorreo:notas`
 * Separadores soportados: `:`, `|` o `,`.
 */
export function parseBulkAccountsText(
  rawText: string,
  defaults?: { notes?: string | null; assignedTo?: string | null }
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
    const lineNotes = parts.slice(3).join(sep).trim() || (defaults?.notes?.trim() || null);
    const assignedTo = defaults?.assignedTo?.trim() || null;

    if (!EMAIL_REGEX.test(email)) {
      invalid.push({ line, reason: 'Correo electrónico inválido.' });
      continue;
    }
    if (!password) {
      invalid.push({ line, reason: 'Falta la contraseña de la cuenta.' });
      continue;
    }
    valid.push({ email, password, emailPassword, assignedTo, notes: lineNotes });
  }

  return { valid, invalid };
}

// ---------------------------------------------------------------------------
// CRUD Admin (Bóveda personal multiservicio)
// ---------------------------------------------------------------------------

export interface ListInventoryOptions {
  status?: AccountInventoryStatus;
  serviceName?: string;
  productId?: string;
  q?: string;
  search?: string;
  limit?: number;
}

export interface InventoryKpis {
  total: number;
  available: number;
  inUse: number;
  disabled: number;
}

export async function listInventory(options: ListInventoryOptions = {}): Promise<{
  items: AccountInventoryItem[];
  kpis: InventoryKpis;
  services: string[];
}> {
  const productIdFilter = options.productId?.trim() || null;
  const serviceFilter = options.serviceName?.trim().toLowerCase() || null;
  const rawStatus = options.status ?? null;
  const statusFilter = rawStatus === 'delivered' ? 'in_use' : rawStatus;
  const searchTerm = (options.q ?? options.search ?? '').trim().toLowerCase() || null;
  const limitCount = Math.max(1, Math.min(500, options.limit ?? 200));

  const snap = await accountInventory().get();
  const all = snap.docs
    .map((doc) => normalizeStoredItem(doc.id, doc.data() as Record<string, unknown>))
    .filter((item) => !productIdFilter || item.productId === productIdFilter)
    .sort((a, b) => {
      const am = typeof a.createdAt?.toMillis === 'function' ? a.createdAt.toMillis() : 0;
      const bm = typeof b.createdAt?.toMillis === 'function' ? b.createdAt.toMillis() : 0;
      return bm - am;
    });

  let available = 0;
  let inUse = 0;
  let disabled = 0;
  const serviceSet = new Map<string, string>();

  for (const item of all) {
    if (item.status === 'available') available += 1;
    else if (item.status === 'in_use') inUse += 1;
    else if (item.status === 'disabled') disabled += 1;

    const svcKey = item.serviceName.toLowerCase();
    if (!serviceSet.has(svcKey)) {
      serviceSet.set(svcKey, item.serviceName);
    }
  }

  const services = Array.from(serviceSet.values()).sort((a, b) =>
    a.localeCompare(b, 'es', { sensitivity: 'base' })
  );

  const filtered = all
    .filter((item) => (!serviceFilter ? true : item.serviceName.toLowerCase() === serviceFilter))
    .filter((item) => {
      if (!statusFilter) return true;
      if (rawStatus === 'delivered') return Boolean(item.wasDelivered);
      return item.status === statusFilter;
    })
    .filter((item) => {
      if (!searchTerm) return true;
      return (
        item.email.toLowerCase().includes(searchTerm) ||
        item.serviceName.toLowerCase().includes(searchTerm) ||
        (item.assignedTo ?? '').toLowerCase().includes(searchTerm) ||
        (item.notes ?? '').toLowerCase().includes(searchTerm) ||
        (item.orderCode ?? '').toLowerCase().includes(searchTerm)
      );
    })
    .slice(0, limitCount);

  return {
    items: filtered,
    kpis: { total: all.length, available, inUse, disabled },
    services,
  };
}

export async function createInventoryAccounts(input: {
  productId?: string | null;
  serviceName?: string;
  assignedTo?: string | null;
  status?: 'available' | 'in_use' | 'disabled';
  items?: ParsedAccountInput[];
  rawText?: string;
  notes?: string | null;
  createdBy: string | null;
}) {
  const defaultServiceName = normalizeServiceName(input.serviceName);
  const defaultAssignedTo = input.assignedTo?.trim() || null;
  const defaultStatus: 'available' | 'in_use' | 'disabled' =
    input.status === 'in_use' || input.status === 'disabled' ? input.status : 'available';
  const productId = input.productId?.trim() || null;

  const candidates: Array<{
    serviceName: string;
    email: string;
    password: string;
    emailPassword: string | null;
    assignedTo: string | null;
    notes: string | null;
    status: 'available' | 'in_use' | 'disabled';
  }> = [];
  const invalid: Array<{ line: string; reason: string }> = [];

  if (Array.isArray(input.items) && input.items.length > 0) {
    for (const row of input.items) {
      const serviceName = normalizeServiceName(row.serviceName ?? defaultServiceName);
      const email = normalizeAccountEmail(row.email);
      const password = String(row.password ?? '').trim();
      const emailPassword = String(row.emailPassword ?? '').trim() || null;
      const assignedTo = String(row.assignedTo ?? defaultAssignedTo ?? '').trim() || null;
      const notes = String(row.notes ?? input.notes ?? '').trim() || null;
      const status: 'available' | 'in_use' | 'disabled' =
        row.status === 'in_use' || row.status === 'disabled'
          ? row.status
          : row.status === 'available'
            ? 'available'
            : defaultStatus;

      if (!EMAIL_REGEX.test(email)) {
        invalid.push({ line: row.email, reason: 'Correo electrónico inválido.' });
        continue;
      }
      if (!password) {
        invalid.push({ line: row.email, reason: 'Falta la contraseña de la cuenta.' });
        continue;
      }
      candidates.push({ serviceName, email, password, emailPassword, assignedTo, notes, status });
    }
  }

  if (input.rawText && input.rawText.trim()) {
    const parsed = parseBulkAccountsText(input.rawText, {
      notes: input.notes,
      assignedTo: defaultAssignedTo,
    });
    for (const row of parsed.valid) {
      candidates.push({
        serviceName: defaultServiceName,
        email: row.email,
        password: row.password,
        emailPassword: row.emailPassword ?? null,
        assignedTo: row.assignedTo ?? defaultAssignedTo,
        notes: row.notes ?? null,
        status: defaultStatus,
      });
    }
    invalid.push(...parsed.invalid);
  }

  if (candidates.length === 0 && invalid.length === 0) {
    throw invalidArgument('No se enviaron cuentas para agregar.');
  }

  // Anti-duplicados inteligente: permite el mismo correo en servicios distintos;
  // solo bloquea misma combinación serviceName (case-insensitive) + email cuando existe activa/disponible/en uso.
  const existingSnap = await accountInventory().get();
  const blockedKeys = new Set<string>();
  for (const doc of existingSnap.docs) {
    const normalized = normalizeStoredItem(doc.id, doc.data() as Record<string, unknown>);
    if (isBlockingStatus(normalized.status)) {
      blockedKeys.add(makeAccountCompositeKey(normalized.serviceName, normalized.email));
    }
  }

  const created: AccountInventoryItem[] = [];
  const skippedDuplicates: Array<{ email: string; serviceName: string; reason: string }> = [];
  const seenInBatch = new Set<string>();
  const ts = now();

  const batch = db.batch();
  for (const item of candidates) {
    const key = makeAccountCompositeKey(item.serviceName, item.email);
    if (blockedKeys.has(key) || seenInBatch.has(key)) {
      skippedDuplicates.push({
        email: item.email,
        serviceName: item.serviceName,
        reason: seenInBatch.has(key)
          ? `Correo duplicado para ${item.serviceName} en este mismo envío.`
          : `Ya existe una cuenta activa/disponible de ${item.serviceName} con ese correo.`,
      });
      continue;
    }
    seenInBatch.add(key);
    const ref = accountInventory().doc();
    const record: Omit<AccountInventoryItem, 'id'> = {
      productId,
      serviceName: item.serviceName,
      email: item.email,
      password: item.password,
      emailPassword: item.emailPassword,
      assignedTo: item.assignedTo,
      notes: item.notes,
      status: item.status,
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
    serviceName?: string;
    email?: string;
    password?: string;
    emailPassword?: string | null;
    assignedTo?: string | null;
    notes?: string | null;
    status?: 'available' | 'in_use' | 'disabled';
  }
): Promise<AccountInventoryItem> {
  const ref = accountInventory().doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw notFound('Cuenta no encontrada.');
  const current = normalizeStoredItem(snap.id, snap.data() as Record<string, unknown>);

  const nextServiceName =
    patch.serviceName !== undefined ? normalizeServiceName(patch.serviceName) : current.serviceName;
  const nextEmail = patch.email !== undefined ? normalizeAccountEmail(patch.email) : current.email;
  if (!EMAIL_REGEX.test(nextEmail)) {
    throw invalidArgument('Correo electrónico inválido.');
  }

  const nextStatus = patch.status !== undefined ? patch.status : current.status;
  const currentKey = makeAccountCompositeKey(current.serviceName, current.email);
  const nextKey = makeAccountCompositeKey(nextServiceName, nextEmail);

  // Solo valida duplicado si cambia la combinación servicio+correo o se reactiva desde disabled
  const needsDupCheck =
    isBlockingStatus(nextStatus) &&
    (nextKey !== currentKey || !isBlockingStatus(current.status));

  if (needsDupCheck) {
    const dupSnap = await accountInventory().where('email', '==', nextEmail).get();
    const hasActiveDup = dupSnap.docs.some((doc) => {
      if (doc.id === id) return false;
      const other = normalizeStoredItem(doc.id, doc.data() as Record<string, unknown>);
      if (!isBlockingStatus(other.status)) return false;
      return makeAccountCompositeKey(other.serviceName, other.email) === nextKey;
    });
    if (hasActiveDup) {
      throw failedPrecondition(
        `Ya existe otra cuenta activa de ${nextServiceName} con ese correo.`
      );
    }
  }

  const updates: Record<string, unknown> = {
    serviceName: nextServiceName,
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
  if (patch.assignedTo !== undefined) {
    updates.assignedTo = patch.assignedTo?.trim() || null;
  }
  if (patch.notes !== undefined) {
    updates.notes = patch.notes?.trim() || null;
  }
  if (patch.status !== undefined) {
    updates.status = patch.status;
  }

  await ref.update(updates);
  return {
    ...current,
    ...(updates as Partial<AccountInventoryItem>),
  };
}

export async function deleteInventoryAccount(id: string): Promise<void> {
  const ref = accountInventory().doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw notFound('Cuenta no encontrada.');
  await ref.delete();
}
