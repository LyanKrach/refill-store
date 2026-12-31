/**
 * Aplicación Express que expone toda la API de Refill Store.
 *
 * Se monta en Cloud Functions como una única función `api`, y Firebase Hosting
 * reescribe `/api/**` hacia ella (ver `firebase.json`). Así el frontend habla
 * con el mismo origen y no hay problemas de CORS en producción.
 */
import express from 'express';
import cors from 'cors';
import { parseAllowedOrigins } from './config/env';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { optionalAuth } from './middleware/auth';
import { ipBlocklistMiddleware } from './middleware/ipBlocklist';
import { publicRouter } from './routes/public.routes';
import { whatsappSyncRouter } from './routes/whatsappSync.routes';
import { ordersRouter } from './routes/orders.routes';
import { cartRouter } from './routes/cart.routes';
import { meRouter } from './routes/me.routes';
import { adminRouter } from './routes/admin.routes';
import { webhooksRouter } from './routes/webhooks.routes';
import { authRouter } from './routes/auth.routes';
import { passkeysRouter } from './routes/passkeys.routes';
import { notificationsRouter } from './routes/notifications.routes';
import { botRouter } from './routes/bot.routes';

export function createApp() {
  const app = express();

  // Cloud Run añade un salto confiable delante de Express (no confiar en toda
  // la cadena `X-Forwarded-For` controlada por el cliente).
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Encabezados de seguridad y no-cache en TODAS las respuestas de la API,
  // incluidos rechazos tempranos (401/403/429/404/500) que Firebase Hosting
  // no siempre cubre con sus reglas `headers`.
  app.use((_req, res, next) => {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  // Los scripts directos (python-requests, curl) y el User-Agent genérico
  // "Mozilla/5.0" se usaron para automatizar consultas de referencias. Los
  // webhooks, la sincronización del bot y el health check quedan excluidos.
  app.use((req, res, next) => {
    const rawPath = req.path;
    const path = rawPath.startsWith('/api/') ? rawPath.slice(4) : rawPath;
    const excluded =
      path === '/health' ||
      path.startsWith('/health/') ||
      path === '/orders/sync-whatsapp' ||
      path.startsWith('/orders/sync-whatsapp/') ||
      path === '/bot' ||
      path.startsWith('/bot/') ||
      path === '/webhooks' ||
      path.startsWith('/webhooks/');
    if (excluded) return next();

    const userAgent = String(req.get('user-agent') ?? '').trim();
    const blocked =
      /python-requests\//i.test(userAgent) ||
      /curl\//i.test(userAgent) ||
      userAgent === 'Mozilla/5.0';
    if (!blocked) return next();

    res.status(403).json({
      ok: false,
      error: {
        code: 'forbidden',
        message: 'User-Agent no permitido para esta operación.',
      },
    });
  });

  app.use(
    cors({
      origin(origin, callback) {
        // Sin origen = petición del propio servidor o de una herramienta CLI.
        if (!origin) return callback(null, true);

        const allowed = parseAllowedOrigins();

        // Las vistas previa generan un subdominio distinto en cada despliegue,
        // así que no se pueden enumerar: se aceptan por patrón.
        //   Firebase: mi-canal--proyecto.web.app
        const isFirebasePreview = /^https:\/\/refill-e254f--[\w-]+\.web\.app$/.test(origin);

        if (allowed.includes(origin) || isFirebasePreview) {
          return callback(null, true);
        }
        return callback(new Error(`Origen no permitido: ${origin}`));
      },
      credentials: false,
      maxAge: 3600,
    })
  );

  app.use(
    express.json({
      limit: '10mb',
      // El webhook del proveedor firma el cuerpo TAL CUAL lo envía: hay que
      // guardarlo crudo antes de parsearlo, porque volver a serializar el JSON
      // cambiaría espacios y orden de claves y la firma no cuadraría nunca.
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );

  // Bloqueo dinámico por IP real (tras resolver proxies confiables, antes de Auth y rutas).
  app.use(ipBlocklistMiddleware);

  // Adjunta el usuario si viene token; las rutas privadas lo exigen aparte.
  app.use(optionalAuth);

  // Hosting reescribe `/api/**`, pero al invocar la función directamente la ruta
  // llega sin ese prefijo. Se montan ambas variantes para que ambos casos
  // funcionen igual (y para que los emuladores sean cómodos).
  const mount = (path: string, router: express.Router) => {
    app.use(path, router);
    app.use(`/api${path}`, router);
  };

  mount('/', publicRouter);
  mount('/auth/passkeys', passkeysRouter);
  mount('/auth', authRouter);
  mount('/orders', whatsappSyncRouter);
  mount('/orders', ordersRouter);
  mount('/bot', botRouter);
  mount('/cart', cartRouter);
  mount('/me', meRouter);
  mount('/notifications', notificationsRouter);
  mount('/admin', adminRouter);
  mount('/webhooks', webhooksRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
