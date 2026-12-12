/** Utilidades de Express: respuestas uniformes, validación y captura de errores. */
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { z, ZodSchema } from 'zod';
import { invalidArgument } from './errors';

/** Envoltorio de respuesta exitosa. */
export function ok<T>(res: Response, data: T, status = 200): Response {
  return res.status(status).json({ ok: true, data });
}

/** Envuelve un handler async para que los rechazos lleguen al error handler. */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

function formatZodIssues(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const path = issue.path.join('.') || '_';
    if (!fields[path]) fields[path] = issue.message;
  }
  return fields;
}

/** Valida `req.body` y devuelve el objeto ya tipado. */
export function parseBody<T extends ZodSchema>(req: Request, schema: T): z.infer<T> {
  const result = schema.safeParse(req.body ?? {});
  if (!result.success) {
    throw invalidArgument('Los datos enviados no son válidos.', {
      fields: formatZodIssues(result.error),
    });
  }
  return result.data;
}

/** Valida `req.query` y devuelve el objeto ya tipado. */
export function parseQuery<T extends ZodSchema>(req: Request, schema: T): z.infer<T> {
  const result = schema.safeParse(req.query ?? {});
  if (!result.success) {
    throw invalidArgument('Los parámetros de consulta no son válidos.', {
      fields: formatZodIssues(result.error),
    });
  }
  return result.data;
}

/** Valida `req.params` y devuelve el objeto ya tipado. */
export function parseParams<T extends ZodSchema>(req: Request, schema: T): z.infer<T> {
  const result = schema.safeParse(req.params ?? {});
  if (!result.success) {
    throw invalidArgument('Ruta inválida.', { fields: formatZodIssues(result.error) });
  }
  return result.data;
}

export function normalizeIpToken(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

export function inCidr(ipInt: number, baseIp: string, prefix: number): boolean {
  const baseInt = ipv4ToInt(baseIp);
  if (baseInt === null) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

/**
 * IPs internas/loopback y rangos de proxy de borde de Google / Firebase Hosting
 * observados entre Hosting y Cloud Run. Se descartan de derecha a izquierda en
 * `X-Forwarded-For` para no caer en spoofing del primer elemento ni colisionar
 * clientes reales detrás de `recargasrefillstore.com`.
 */
function isTrustedProxyIp(ip: string): boolean {
  const clean = normalizeIpToken(ip).toLowerCase();
  if (!clean) return true;
  if (clean === '::1' || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80:')) {
    return true;
  }
  const ipInt = ipv4ToInt(clean);
  if (ipInt === null) return false;
  return (
    inCidr(ipInt, '127.0.0.0', 8) ||
    inCidr(ipInt, '10.0.0.0', 8) ||
    inCidr(ipInt, '172.16.0.0', 12) ||
    inCidr(ipInt, '192.168.0.0', 16) ||
    inCidr(ipInt, '169.254.0.0', 16) ||
    inCidr(ipInt, '64.233.160.0', 19) ||
    inCidr(ipInt, '66.102.0.0', 20) ||
    inCidr(ipInt, '66.249.64.0', 19) ||
    inCidr(ipInt, '74.125.0.0', 16) ||
    inCidr(ipInt, '192.178.0.0', 15) ||
    inCidr(ipInt, '35.191.0.0', 16) ||
    inCidr(ipInt, '130.211.0.0', 22) ||
    // Rangos de Cloudflare proxy (el dominio está detrás de Cloudflare + Hosting)
    inCidr(ipInt, '173.245.48.0', 20) ||
    inCidr(ipInt, '103.21.244.0', 22) ||
    inCidr(ipInt, '103.22.200.0', 22) ||
    inCidr(ipInt, '103.31.4.0', 22) ||
    inCidr(ipInt, '141.101.64.0', 18) ||
    inCidr(ipInt, '108.162.192.0', 18) ||
    inCidr(ipInt, '190.93.240.0', 20) ||
    inCidr(ipInt, '188.114.96.0', 20) ||
    inCidr(ipInt, '197.234.240.0', 22) ||
    inCidr(ipInt, '198.41.128.0', 17) ||
    inCidr(ipInt, '162.158.0.0', 15) ||
    inCidr(ipInt, '104.16.0.0', 13) ||
    inCidr(ipInt, '104.24.0.0', 14) ||
    inCidr(ipInt, '172.64.0.0', 13) ||
    inCidr(ipInt, '131.0.72.0', 22)
  );
}

function readHeaderIp(req: Request, headerName: string): string | null {
  const raw = req.headers[headerName];
  const value = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : '';
  if (!value) return null;
  const first = value.split(',')[0] ?? '';
  const clean = normalizeIpToken(first);
  return clean || null;
}

/**
 * IP real del cliente detrás de Cloud Run / Firebase Hosting / Cloudflare.
 *
 * GFE añade la IP real a la DERECHA de `X-Forwarded-For`, por lo que tomar el
 * índice 0 permite spoofing trivial (`X-Forwarded-For: 1.2.3.4`). Recorrer de
 * derecha a izquierda saltando únicamente proxies confiables obtiene la IP real
 * en invocación directa a Cloud Run (ignorando headers falsificados) y, si
 * toda la cadena `X-Forwarded-For` consta de proxies confiables (Cloudflare +
 * Firebase Hosting), recurre a los headers de borde del proxy confiable.
 */
export function clientIp(req: Request): string | null {
  const forwarded = req.headers['x-forwarded-for'];
  const rawList =
    typeof forwarded === 'string'
      ? forwarded.split(',')
      : Array.isArray(forwarded)
        ? forwarded.flatMap((entry) => entry.split(','))
        : [];

  const ips = rawList.map(normalizeIpToken).filter(Boolean);
  for (let i = ips.length - 1; i >= 0; i -= 1) {
    if (!isTrustedProxyIp(ips[i])) {
      return ips[i];
    }
  }

  const immediateHop = ips.length > 0 ? ips[ips.length - 1] : req.ip ? normalizeIpToken(req.ip) : null;
  if (immediateHop && isTrustedProxyIp(immediateHop)) {
    const trustedEdgeHeaders = [
      'cf-connecting-ip',
      'true-client-ip',
      'fastly-client-ip',
      'x-appengine-user-ip',
      'x-real-ip',
    ];
    for (const headerName of trustedEdgeHeaders) {
      const candidate = readHeaderIp(req, headerName);
      if (candidate && !isTrustedProxyIp(candidate)) {
        return candidate;
      }
    }
  }

  if (ips.length > 0) {
    return ips[ips.length - 1];
  }
  return req.ip ? normalizeIpToken(req.ip) : null;
}

export function userAgent(req: Request): string | null {
  const ua = req.headers['user-agent'];
  return typeof ua === 'string' ? ua.slice(0, 300) : null;
}

/** Parámetros de paginación comunes a los listados del panel. */
export const paginationSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().optional(),
});
