/** Consultas y mutaciones de órdenes del cliente. */
import { useEffect, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { api } from '@/lib/api';
import { QUERY_KEYS, LIVE_ORDER_STATUSES } from '@/lib/constants';
import { syncRateFromServerResponse } from '@/lib/dailyRateCache';
import { useAuth } from '@/providers/AuthProvider';
import type {
  CreateOrderResponse,
  Order,
  OrderEvent,
  PaymentInstructions,
  PaymentProofExtraction,
  PlayerFieldLabel,
  PricePreview,
  SupportedProofMimeType,
  VerifyPaymentResponse,
} from '@/types/models';

/** Respuesta de `GET /orders/:id`: la orden más todo lo necesario para pagarla. */
export interface OrderDetailResponse {
  order: Order;
  events: OrderEvent[];
  payment: PaymentInstructions;
  playerFieldLabels: PlayerFieldLabel[];
}

/**
 * Historial de órdenes del cliente, por páginas.
 *
 * Antes traía 20 y se quedaba ahí: quien llevara más compras no podía llegar a
 * las viejas desde la web.
 */
export function useMyOrders(status?: string) {
  const { user } = useAuth();
  const path = `/orders${status ? `?status=${status}` : ''}`;

  const query = useInfiniteQuery({
    queryKey: QUERY_KEYS.orders(status),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const separator = path.includes('?') ? '&' : '?';
      const url = pageParam ? `${path}${separator}cursor=${encodeURIComponent(pageParam)}` : path;
      return api.get<{ orders: Order[]; nextCursor: string | null }>(url);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: Boolean(user),
    staleTime: 20_000,
  });

  return {
    orders: query.data?.pages.flatMap((page) => page.orders) ?? [],
    isLoading: query.isLoading,
    error: query.error,
    hasMore: Boolean(query.hasNextPage),
    loadMore: () => void query.fetchNextPage(),
    isLoadingMore: query.isFetchingNextPage,
  };
}

export function useOrder(orderId: string | undefined) {
  const { user } = useAuth();

  return useQuery({
    queryKey: QUERY_KEYS.order(orderId ?? ''),
    queryFn: () => api.get<OrderDetailResponse>(`/orders/${orderId}`),
    enabled: Boolean(orderId && user),
    staleTime: 5_000,
  });
}

/**
 * Escucha la orden en tiempo real mientras su estado siga cambiando solo.
 *
 * El despacho puede tardar unos segundos (sobre todo en combos, que encadenan
 * varias llamadas al proveedor). En vez de hacer polling, se lee directamente
 * el documento: las reglas permiten al dueño leer su propia orden.
 */
export function useLiveOrder(orderId: string | undefined, initial?: Order) {
  const { user } = useAuth();
  const [order, setOrder] = useState<Order | undefined>(initial);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (initial) setOrder(initial);
  }, [initial]);

  const shouldListen = Boolean(
    orderId && user && order && LIVE_ORDER_STATUSES.includes(order.status)
  );

  useEffect(() => {
    if (!shouldListen || !orderId) return undefined;

    const unsubscribe = onSnapshot(
      doc(db, 'orders', orderId),
      (snapshot) => {
        if (!snapshot.exists()) return;
        const next = { id: snapshot.id, ...snapshot.data() } as Order;
        setOrder(next);

        // Al llegar a un estado estable se refresca la caché para que las
        // listas y el historial de eventos también queden al día.
        if (!LIVE_ORDER_STATUSES.includes(next.status)) {
          void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.order(orderId) });
          void queryClient.invalidateQueries({ queryKey: ['orders'] });
        }
      },
      () => {
        // Sin permisos o sin red: se sigue mostrando el último estado conocido.
      }
    );

    return unsubscribe;
  }, [shouldListen, orderId, queryClient]);

  return order;
}

export function useCreateOrder() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: {
      gameId: string;
      productId: string;
      /** Datos del jugador por clave de campo: `{ playerId, zoneId }`. */
      playerFields: Record<string, string>;
      playerNickname?: string | null;
      quantity?: number;
      couponCode?: string | null;
      creatorCode?: string | null;
      contactPhone?: string | null;
      deliveryEmail?: string | null;
      paymentMethod?: 'pagomovil_bdv' | 'transfer' | 'binance_pay';
      useWallet?: boolean;
      walletAmountUsd?: number;
    }) => api.post<CreateOrderResponse>('/orders', input),
    onSuccess: (data) => {
      syncRateFromServerResponse(data?.order?.pricing?.rate, queryClient);
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.me });
    },
  });
}

export function useCreateCartOrder() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: {
      items: Array<{
        gameId: string;
        productId: string;
        quantity: number;
        playerFields?: Record<string, string>;
        playerId?: string;
        serverId?: string | null;
        playerNickname?: string | null;
        deliveryEmail?: string | null;
        targetEmail?: string | null;
        contactPhone?: string | null;
        manualData?: Record<string, string> | null;
      }>;
      couponCode?: string | null;
      clientPlatform?: 'web' | 'app';
      creatorCode?: string | null;
      paymentMethod?: 'pagomovil_bdv' | 'transfer' | 'binance_pay';
      contactPhone?: string | null;
      deliveryEmail?: string | null;
      targetEmail?: string | null;
      useWallet?: boolean;
      walletAmountUsd?: number;
      customerNote?: string | null;
    }) => api.post<CreateOrderResponse>('/orders', input),
    onSuccess: (data) => {
      syncRateFromServerResponse(data?.order?.pricing?.rate, queryClient);
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.me });
    },
  });
}

export function useCartPricePreview() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      items: Array<{
        productId: string;
        gameId?: string;
        quantity: number;
        playerId?: string | null;
      }>;
      couponCode?: string | null;
      creatorCode?: string | null;
      useWallet?: boolean;
      walletAmountUsd?: number;
    }) => api.post<PricePreview>('/orders/preview', { ...input, clientPlatform: 'web' }),
    onSuccess: (data) => {
      syncRateFromServerResponse(data?.rate, queryClient);
    },
  });
}

export function useVerifyPayment(orderId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (reference: string) =>
      api.post<VerifyPaymentResponse>(`/orders/${orderId}/verify`, { reference }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.order(orderId ?? '') });
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.me });
    },
  });
}

export function useCancelOrder() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (orderId: string) => api.post<{ order: Order }>(`/orders/${orderId}/cancel`),
    onSuccess: (_data, orderId) => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.order(orderId) });
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
    },
  });
}

/** Previsualiza el total con cupón y descuento por nivel antes de crear la orden. */
export function usePricePreview() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      productId: string;
      quantity?: number;
      couponCode?: string | null;
      creatorCode?: string | null;
      contactPhone?: string | null;
      deliveryEmail?: string | null;
      paymentMethod?: 'pagomovil_bdv' | 'transfer' | 'binance_pay';
      useWallet?: boolean;
      walletAmountUsd?: number;
      /** Permite validar ya el límite del cupón por ID de jugador. */
      playerId?: string | null;
    }) => api.post<PricePreview>('/orders/preview', input),
    onSuccess: (data) => {
      syncRateFromServerResponse(data?.rate, queryClient);
    },
  });
}

/**
 * Cambia el método de pago de una orden pendiente.
 *
 * Devuelve las instrucciones nuevas para que la pantalla pinte los datos del
 * método elegido sin recargar nada.
 */
export function useSetPaymentMethod(orderId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (method: 'pagomovil_bdv' | 'transfer' | 'binance_pay') =>
      api.patch<CreateOrderResponse>(`/orders/${orderId}/payment-method`, { method }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.order(orderId ?? '') });
    },
  });
}

/** Paga la orden pendiente con el saldo interno (RefillCoins). */
export function usePayWithWallet(orderId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () => api.post<{ order: Order }>(`/orders/${orderId}/pay-with-wallet`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.order(orderId ?? '') });
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.me });
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    },
  });
}

/** Envía la captura de pago al backend para extraer referencia, monto y banco con Gemini Vision. */
export function useAnalyzePaymentProof() {
  return useMutation({
    mutationFn: (input: {
      imageBase64: string;
      mimeType: SupportedProofMimeType;
      orderId?: string;
    }) => api.post<PaymentProofExtraction>('/orders/analyze-payment-proof', input),
  });
}
