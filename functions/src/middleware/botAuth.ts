/**
 * Autenticación Server-to-Server para los endpoints `/api/bot/*` consumidos
 * por `refillbot-pro`.
 *
 * Valida el encabezado `x-bot-api-key` contra `BOT_API_KEY` usando comparación
 * en tiempo constante (`crypto.timingSafeEqual`). Nunca acepta la clave por
 * query string ni registra su valor en logs.
 */
import { timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { botApiKey } from '../config/env';

function safeEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export const requireBotApiKey: RequestHandler = (req, res, next) => {
  const configured = botApiKey();
  if (!configured) {
    res.status(503).json({
      ok: false,
      error: {
        code: 'service_unavailable',
        message: 'API de bot no configurada.',
      },
    });
    return;
  }

  const provided = String(req.header('x-bot-api-key') ?? '').trim();
  if (!provided) {
    res.status(401).json({
      ok: false,
      error: {
        code: 'unauthenticated',
        message: 'API key de bot requerida.',
      },
    });
    return;
  }

  if (!safeEquals(provided, configured)) {
    res.status(401).json({
      ok: false,
      error: {
        code: 'unauthenticated',
        message: 'API key de bot inválida.',
      },
    });
    return;
  }

  next();
};
