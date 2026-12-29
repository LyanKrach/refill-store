/**
 * Backfill seguro e idempotente para unificar órdenes `wa_*` guest hacia
 * usuarios existentes con teléfono normalizado único.
 *
 * Uso:
 *   - Dry-run (por defecto, 0 escrituras):
 *       node functions/scripts/backfillClaimGuestWhatsappOrders.cjs
 *   - Aplicar cambios reales (DOBLE opt-in obligatorio):
 *       node functions/scripts/backfillClaimGuestWhatsappOrders.cjs --apply --confirm
 */
const args = new Set(process.argv.slice(2));
const wantsApply = args.has('--apply');
const hasConfirm = args.has('--confirm');

if (wantsApply && !hasConfirm) {
  console.error(
    'ERROR: Para ejecutar en modo escritura debes pasar AMBOS flags: --apply --confirm'
  );
  process.exit(1);
}

const dryRun = !wantsApply;

const { users } = require('../lib/config/firebase');
const { normalizePhone, normalizeWhatsappPhoneE164 } = require('../lib/lib/phone');
const {
  claimGuestWhatsappOrdersForUser,
  maskPhoneForLog,
} = require('../lib/services/whatsappOrderClaim');
const { round } = require('../lib/lib/money');

function isAdminLike(data) {
  const role = String(data?.role ?? '').toLowerCase();
  return role === 'admin' || role === 'staff';
}

async function main() {
  console.log(
    dryRun
      ? '=== BACKFILL WHATSAPP ORDERS [DRY-RUN — SIN ESCRITURAS] ==='
      : '=== BACKFILL WHATSAPP ORDERS [APPLY + CONFIRM — ESCRIBIENDO] ==='
  );

  const usersSnap = await users().get();
  const byPhone = new Map();

  for (const doc of usersSnap.docs) {
    if (doc.id.startsWith('whatsapp:')) continue;
    const data = doc.data() || {};
    if (isAdminLike(data)) continue;

    const rawPhone = data.phoneNormalized || data.phone || '';
    const normalizedPhone =
      normalizeWhatsappPhoneE164(rawPhone) || normalizePhone(rawPhone) || '';
    if (!normalizedPhone || !/^\+[1-9]\d{7,14}$/.test(normalizedPhone)) continue;

    if (!byPhone.has(normalizedPhone)) byPhone.set(normalizedPhone, []);
    byPhone.get(normalizedPhone).push({ uid: doc.id, data });
  }

  let totalUsersScanned = 0;
  let totalUsersMatched = 0;
  let totalOrders = 0;
  let totalPoints = 0;
  let totalUsd = 0;
  let skippedAmbiguousPhones = 0;
  let errors = 0;

  for (const [normalizedPhone, list] of byPhone.entries()) {
    if (list.length !== 1) {
      skippedAmbiguousPhones += 1;
      continue;
    }

    const { uid, data } = list[0];
    totalUsersScanned += 1;

    try {
      const result = await claimGuestWhatsappOrdersForUser({
        uid,
        normalizedPhone,
        userEmail: data.email ?? null,
        displayName: data.displayName ?? null,
        photoURL: data.photoURL ?? null,
        claimedVia: 'backfill',
        dryRun,
      });

      if (result.claimedCount > 0) {
        totalUsersMatched += 1;
        totalOrders += result.claimedCount;
        totalPoints += result.totalPointsAdded;
        totalUsd = round(totalUsd + result.totalUsdAdded, 2);

        console.log(
          JSON.stringify({
            uid,
            normalizedPhone: maskPhoneForLog(normalizedPhone),
            claimedCount: result.claimedCount,
            pointsAdded: result.totalPointsAdded,
            usdAdded: result.totalUsdAdded,
            batchCount: result.batchCount,
          })
        );
      }
    } catch (err) {
      errors += 1;
      console.error(
        `ERROR en usuario ${uid} (${maskPhoneForLog(normalizedPhone)}):`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  console.log('--- RESUMEN ---');
  console.log(
    JSON.stringify(
      {
        mode: dryRun ? 'dry-run' : 'apply',
        totalUsersScanned,
        skippedAmbiguousPhones,
        totalUsersMatched,
        totalOrders,
        totalPoints,
        totalUsd,
        errors,
      },
      null,
      2
    )
  );
  process.exit(0);
}

main().catch((err) => {
  console.error('Error fatal en backfill:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
