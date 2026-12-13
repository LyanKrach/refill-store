/**
 * Solicitudes de registro para cuentas nuevas cuyo correo no es `@gmail.com`.
 *
 * Nunca se almacenan contraseñas en Firestore: cuando el administrador aprueba
 * una solicitud creada desde la web, se crea el usuario en Firebase Auth y se le
 * envía un enlace seguro para definir su contraseña junto con la bienvenida.
 */
import { auth, now, registrationRequests, users } from '../config/firebase';
import { AppError, failedPrecondition, invalidArgument, notFound } from '../lib/errors';
import { hasEmailPlusAlias, isBlockedEmailDomain, isGmailEmail, isOwnReservedEmail } from '../lib/ids';
import { log } from '../lib/logger';
import { normalizePhone } from '../lib/phone';
import type { AuthUser } from '../middleware/auth';
import { addBlockedIp } from '../middleware/ipBlocklist';
import type { RegistrationRequest } from '../types/models';
import * as audit from './audit';
import { sendPasswordReset } from './passwordReset';
import * as usersService from './users';
import { sendWelcomeEmail } from './welcomeEmail';

function toMillis(ts: unknown): number {
  if (!ts) return 0;
  if (typeof (ts as { toMillis?: unknown }).toMillis === 'function') {
    return (ts as { toMillis: () => number }).toMillis();
  }
  const secs = (ts as { _seconds?: number; seconds?: number })._seconds ?? (ts as { seconds?: number }).seconds;
  return typeof secs === 'number' ? secs * 1000 : 0;
}

export interface SubmitRegistrationInput {
  email: string;
  displayName?: string | null;
  phone?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export async function submitRegistrationRequest(
  input: SubmitRegistrationInput
): Promise<RegistrationRequest> {
  const cleanEmail = input.email.trim().toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw invalidArgument('El correo electrónico no tiene un formato válido.');
  }
  if (
    isBlockedEmailDomain(cleanEmail) ||
    isOwnReservedEmail(cleanEmail) ||
    hasEmailPlusAlias(cleanEmail)
  ) {
    throw invalidArgument(
      'No se permiten alias con "+" ni correos de dominios de prueba, desechables o reservados.'
    );
  }
  if (isGmailEmail(cleanEmail)) {
    throw invalidArgument('Las cuentas @gmail.com se registran directamente sin aprobación.');
  }
  await usersService.assertCanonicalEmailNotBlocked(cleanEmail);

  let normalizedPhone: string | null = null;
  if (input.phone && input.phone.trim()) {
    normalizedPhone = normalizePhone(input.phone.trim()) || null;
    if (!normalizedPhone || normalizedPhone.length < 8) {
      throw invalidArgument('El número de teléfono no tiene un formato válido.');
    }
  }

  const existingUsers = await users().where('email', '==', cleanEmail).limit(1).get();
  if (!existingUsers.empty) {
    const existingData = existingUsers.docs[0].data() as { approvalStatus?: string };
    if (existingData.approvalStatus !== 'pending' && existingData.approvalStatus !== 'rejected') {
      throw new AppError('already_exists', 'Ya existe una cuenta registrada con ese correo.');
    }
  }

  const existingAuth = await auth.getUserByEmail(cleanEmail).catch(() => null);
  if (existingAuth && !existingAuth.disabled) {
    throw new AppError('already_exists', 'Ya existe una cuenta registrada con ese correo.');
  }

  const timestamp = now();
  const cleanName = input.displayName?.trim().slice(0, 60) || null;
  const pendingSnap = await registrationRequests()
    .where('email', '==', cleanEmail)
    .where('status', '==', 'pending')
    .limit(1)
    .get();

  if (!pendingSnap.empty) {
    const doc = pendingSnap.docs[0];
    const current = doc.data() as Omit<RegistrationRequest, 'id'>;
    const patch = {
      displayName: cleanName ?? current.displayName ?? null,
      phone: normalizedPhone ?? current.phone ?? null,
      ip: input.ip ?? current.ip ?? null,
      userAgent: input.userAgent ?? current.userAgent ?? null,
      updatedAt: timestamp,
    };
    await doc.ref.set(patch, { merge: true });
    return { id: doc.id, ...current, ...patch };
  }

  const payload: Omit<RegistrationRequest, 'id'> = {
    email: cleanEmail,
    displayName: cleanName,
    phone: normalizedPhone,
    uid: existingAuth?.uid ?? null,
    source: 'web_form',
    ip: input.ip ?? null,
    userAgent: input.userAgent ?? null,
    status: 'pending',
    reviewedBy: null,
    reviewedAt: null,
    blockedIp: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const ref = await registrationRequests().add(payload);
  return { id: ref.id, ...payload };
}

export async function listRegistrationRequests(options?: {
  status?: 'pending' | 'approved' | 'rejected' | 'all';
}): Promise<{ requests: RegistrationRequest[]; pendingCount: number }> {
  const snap = await registrationRequests().get();
  const all = snap.docs
    .map((doc) => ({ id: doc.id, ...doc.data() }) as RegistrationRequest)
    .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));

  const pendingCount = all.filter((item) => item.status === 'pending').length;
  const status = options?.status ?? 'pending';
  const requests = status === 'all' ? all : all.filter((item) => item.status === status);
  return { requests, pendingCount };
}

export async function approveRegistrationRequest(
  requestId: string,
  adminUser: AuthUser,
  adminIp?: string | null
): Promise<{ request: RegistrationRequest; uid: string }> {
  const docRef = registrationRequests().doc(requestId);
  const snap = await docRef.get();
  if (!snap.exists) {
    throw notFound('Solicitud de registro no encontrada.');
  }

  const request = { id: snap.id, ...snap.data() } as RegistrationRequest;
  if (request.status !== 'pending') {
    throw failedPrecondition('Esta solicitud ya fue procesada.');
  }

  let targetUid = request.uid;
  if (targetUid) {
    await auth.updateUser(targetUid, {
      disabled: false,
      ...(request.displayName ? { displayName: request.displayName } : {}),
    });
  } else {
    const existingAuth = await auth.getUserByEmail(request.email).catch(() => null);
    if (existingAuth) {
      targetUid = existingAuth.uid;
      await auth.updateUser(targetUid, {
        disabled: false,
        ...(request.displayName && !existingAuth.displayName ? { displayName: request.displayName } : {}),
      });
    } else {
      const created = await auth.createUser({
        email: request.email,
        ...(request.displayName ? { displayName: request.displayName } : {}),
        disabled: false,
      });
      targetUid = created.uid;
    }
  }

  await usersService.approveProfile({
    uid: targetUid,
    email: request.email,
    displayName: request.displayName,
    phone: request.phone,
  });

  const timestamp = now();
  const reviewer = adminUser.email ?? adminUser.uid;
  const updated: RegistrationRequest = {
    ...request,
    uid: targetUid,
    status: 'approved',
    reviewedBy: reviewer,
    reviewedAt: timestamp,
    updatedAt: timestamp,
  };
  await docRef.set(
    {
      uid: targetUid,
      status: 'approved',
      reviewedBy: reviewer,
      reviewedAt: timestamp,
      updatedAt: timestamp,
    },
    { merge: true }
  );

  // Si la solicitud vino del formulario web (sin cuenta previa en Auth),
  // enviamos un enlace para que el cliente defina su contraseña.
  if (request.source === 'web_form' || !request.uid) {
    await sendPasswordReset(request.email, 'web').catch((error) => {
      log.warn('No se pudo enviar enlace de contraseña al aprobar registro', {
        email: request.email,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  void sendWelcomeEmail(request.email, request.displayName);

  await audit.record({
    action: audit.ACTIONS.REGISTRATION_APPROVED,
    actorUid: adminUser.uid,
    actorEmail: adminUser.email,
    targetType: 'registrationRequest',
    targetId: request.id,
    summary: `Aprobó solicitud de registro para ${request.email}.`,
    data: { email: request.email, uid: targetUid, source: request.source },
    ip: adminIp ?? null,
  });

  return { request: updated, uid: targetUid };
}

export async function rejectRegistrationRequest(
  requestId: string,
  adminUser: AuthUser,
  options: { blockIp?: boolean } = {},
  adminIp?: string | null
): Promise<{ request: RegistrationRequest; blockedIp: string | null }> {
  const docRef = registrationRequests().doc(requestId);
  const snap = await docRef.get();
  if (!snap.exists) {
    throw notFound('Solicitud de registro no encontrada.');
  }

  const request = { id: snap.id, ...snap.data() } as RegistrationRequest;
  if (request.status !== 'pending') {
    throw failedPrecondition('Esta solicitud ya fue procesada.');
  }

  const timestamp = now();
  if (request.uid) {
    await auth.deleteUser(request.uid).catch((error: { code?: string }) => {
      if (error?.code !== 'auth/user-not-found') {
        log.warn('Error eliminando usuario Auth rechazado', {
          uid: request.uid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    const userRef = users().doc(request.uid);
    const userSnap = await userRef.get();
    if (userSnap.exists) {
      await userRef.set({ approvalStatus: 'rejected', updatedAt: timestamp }, { merge: true });
    }
  }

  const reviewer = adminUser.email ?? adminUser.uid;
  let blockedIp: string | null = null;
  if (options.blockIp && request.ip) {
    blockedIp = await addBlockedIp(request.ip, {
      reason: `Solicitud de registro rechazada (${request.email})`,
      addedBy: reviewer,
      requestId: request.id,
    });
  }

  const updated: RegistrationRequest = {
    ...request,
    status: 'rejected',
    reviewedBy: reviewer,
    reviewedAt: timestamp,
    blockedIp,
    updatedAt: timestamp,
  };
  await docRef.set(
    {
      status: 'rejected',
      reviewedBy: reviewer,
      reviewedAt: timestamp,
      blockedIp,
      updatedAt: timestamp,
    },
    { merge: true }
  );

  await audit.record({
    action: audit.ACTIONS.REGISTRATION_REJECTED,
    actorUid: adminUser.uid,
    actorEmail: adminUser.email,
    targetType: 'registrationRequest',
    targetId: request.id,
    summary: `Rechazó solicitud de registro para ${request.email}${blockedIp ? ` y bloqueó IP ${blockedIp}` : ''}.`,
    data: { email: request.email, uid: request.uid, blockedIp },
    ip: adminIp ?? null,
  });

  return { request: updated, blockedIp };
}
