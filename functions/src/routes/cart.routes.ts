/** Endpoints autenticados de sincronización del carrito global (`/api/cart`). */
import { Router } from 'express';
import { asyncHandler, ok, parseBody } from '../lib/http';
import { currentUser, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import * as userCartsService from '../services/userCarts';

export const cartRouter = Router();

cartRouter.use(requireAuth);

const cartReadLimit = rateLimit({
  name: 'cart_read',
  max: 60,
  windowSeconds: 60,
  keyResolver: (req) => req.user?.uid ?? 'anon',
  message: 'Demasiadas consultas de carrito. Espera un momento.',
});

const cartWriteLimit = rateLimit({
  name: 'cart_write',
  max: 40,
  windowSeconds: 60,
  keyResolver: (req) => req.user?.uid ?? 'anon',
  message: 'Demasiadas actualizaciones de carrito. Espera un momento.',
});

cartRouter.get(
  '/',
  cartReadLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const result = await userCartsService.getUserCart(user.uid);
    ok(res, result);
  })
);

cartRouter.put(
  '/',
  cartWriteLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const body = parseBody(req, userCartsService.saveUserCartSchema);
    const result = await userCartsService.saveUserCart(user.uid, body);
    ok(res, result);
  })
);

cartRouter.delete(
  '/',
  cartWriteLimit,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    await userCartsService.deleteUserCart(user.uid);
    ok(res, { deleted: true });
  })
);
