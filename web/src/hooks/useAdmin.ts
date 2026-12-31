/** Consultas y mutaciones del panel de administración. */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { QUERY_KEYS } from '@/lib/constants';
import { clearDailyConfigCache } from '@/lib/dailyRateCache';
import type {
  AccountInventoryItem,
  AccountInventoryStatus,
  CommissionEntry,
  Creator,
  StoreModal,
  NonDirectPricingRule,
  TierDefinition,
  UserTier,
  AdminAlert,
  AdminOverview,
  AppConfig,
  AuditLog,
  CentralOneMaintenanceState,
  MaintenanceSource,
  BankLedgerEntry,
  BankLedgerQueryResult,
  BcvRateRecord,
  Coupon,
  DispatchCallResult,
  Game,
  Order,
  OrderEvent,
  PlayerFieldLabel,
  Product,
  ProviderRecord,
  ProvidersStatus,
  ProviderSync,
  RegistrationRequest,
  Ticket,
  TopProductsResponse,
  UserProfile,
  WalletTransaction,
} from '@/types/models';
import type { AdminDualBotConfig } from '@/features/chatbot/useChatbotConfig';

// --- Dashboard -------------------------------------------------------------

export function useAdminOverview(days: number) {
  return useQuery({
    queryKey: QUERY_KEYS.adminOverview(days),
    queryFn: () => api.get<AdminOverview>(`/admin/overview?days=${days}`),
    staleTime: 60_000,
    refetchInterval: 120_000,
  });
}

export function useAdminTopProducts(days: number) {
  return useQuery({
    queryKey: QUERY_KEYS.adminTopProducts(days),
    queryFn: () => api.get<TopProductsResponse>(`/admin/top-products?days=${days}`),
    staleTime: 120_000,
  });
}

export function useProvidersStatus() {
  return useQuery({
    queryKey: QUERY_KEYS.adminProviders,
    queryFn: () => api.get<ProvidersStatus>('/admin/providers/status'),
    // El saldo del proveedor cambia con cada venta: conviene refrescarlo más a
    // menudo que el resto de la configuración.
    staleTime: 60_000,
    refetchInterval: 180_000,
  });
}

export function useAdminProviders(enabled = true) {
  return useQuery({
    queryKey: QUERY_KEYS.adminProvidersList,
    queryFn: () => api.get<{ providers: ProviderRecord[] }>('/admin/providers'),
    staleTime: 60_000,
    enabled,
  });
}

export function useCreateProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { id?: string; name: string; notes?: string | null; active?: boolean }) =>
      api.post<{ provider: ProviderRecord }>('/admin/providers', body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminProvidersList });
    },
  });
}

export function useUpdateProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: {
      id: string;
      data: { name?: string; active?: boolean; notes?: string | null };
    }) => api.patch<{ provider: ProviderRecord }>(`/admin/providers/${params.id}`, params.data),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminProvidersList });
    },
  });
}

// --- Central One ----------------------------------------------------------

/** URL que hay que registrar en el portal de Central One (Integración → Webhooks). */
export const CENTRAL_ONE_WEBHOOK_URL = 'https://recargasrefillstore.com/api/webhooks/centralone';

/** Saldo de la cuenta de Central One (USD). */
export interface CentralOneBalance {
  availableUsd: number;
  heldUsd: number;
  totalUsd: number;
  currency: string;
}

/** Una entrega del webhook según Central One (sus últimas, no las nuestras). */
export interface CentralOneWebhookDelivery {
  id: string;
  event: string;
  status: string;
  attempts: number;
  lastHttpStatus: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string | null;
}

/** Lo que Central One dice tener registrado; `null` si no se pudo consultar. */
export interface CentralOneRegisteredWebhook {
  exists?: boolean;
  url?: string | null;
  events?: string[];
  status?: string | null;
  includeCodes?: boolean;
}

export interface CentralOneAccountResponse {
  balance: CentralOneBalance | null;
  balanceError: string | null;
  webhook: {
    expectedUrl: string;
    secretConfigured: boolean;
    lastWebhookAt: string | null;
    // El backend reenvía lo que devuelve Central One: se lee con cuidado.
    registered: CentralOneRegisteredWebhook | null;
    /** Por qué no se pudo leer `registered` (llave sin permiso, caída…). */
    registeredError?: string | null;
  };
  deliveries: CentralOneWebhookDelivery[];
  deliveriesError?: string | null;
}

/**
 * Saldo, webhook y últimas entregas de Central One.
 *
 * Son varias llamadas al proveedor por cada lectura: sólo se piden en la
 * pantalla de configuración y sin refresco agresivo.
 */
export function useCentralOneAccount(enabled = true) {
  return useQuery({
    queryKey: QUERY_KEYS.adminCentralOneAccount,
    queryFn: () => api.get<CentralOneAccountResponse>('/admin/providers/centralone/account'),
    staleTime: 60_000,
    enabled,
  });
}

/** Pide a Central One que envíe un `webhook.test` al endpoint registrado. */
export function useTestCentralOneWebhook() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.post<{ ok: boolean; message?: string | null }>('/admin/providers/centralone/webhook/test'),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminCentralOneAccount });
    },
  });
}

/** Fila de `GET /admin/providers/centralone/sync/history` (fechas en ISO). */
export type CentralOneSyncRun = Pick<
  ProviderSync,
  'id' | 'status' | 'trigger' | 'createdAt' | 'startedAt' | 'finishedAt' | 'summary' | 'error'
>;

/**
 * Últimas sincronizaciones del catálogo.
 *
 * La sync corre en segundo plano (un trigger de Firestore, varios minutos):
 * mientras haya una en cola o corriendo se consulta cada pocos segundos para
 * que el panel muestre cuándo termina sin recargar.
 */
export function useCentralOneSyncHistory(enabled = true) {
  return useQuery({
    queryKey: QUERY_KEYS.adminCentralOneSyncs,
    queryFn: () =>
      api.get<{ items: CentralOneSyncRun[] }>('/admin/providers/centralone/sync/history'),
    staleTime: 30_000,
    enabled,
    refetchInterval: (query) =>
      query.state.data?.items.some((run) => run.status === 'queued' || run.status === 'running')
        ? 5_000
        : false,
  });
}

/**
 * Encola una sincronización (202 `{syncId}`); 409 si ya hay una activa.
 *
 * No espera a que termine: el historial se encarga de mostrar el progreso.
 */
export function useSyncCentralOneCatalog() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ syncId: string }>('/admin/providers/centralone/sync'),
    onSettled: () => {
      // También tras un 409: la que ya estaba en curso tiene que aparecer.
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminCentralOneSyncs });
    },
  });
}

// --- Órdenes ---------------------------------------------------------------

export interface AdminOrderFilters {
  status?: string;
  gameId?: string;
  fulfillment?: 'auto' | 'manual';
  playerId?: string;
  uid?: string;
  limit?: number;
}

function toQueryString(filters: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : '';
}

/** Forma de una respuesta paginada del backend. */
type PagedResponse<K extends string, T> = {
  [P in K]: T[];
} & { nextCursor: string | null; total?: number };

export interface PagedList<T> {
  /** Todas las páginas ya cargadas, en un solo arreglo. */
  items: T[];
  /** Total en el servidor con los filtros aplicados. */
  total: number | null;
  isLoading: boolean;
  error: unknown;
  hasMore: boolean;
  loadMore: () => void;
  isLoadingMore: boolean;
}

/**
 * Lista paginada por cursor.
 *
 * Concentra aquí la mecánica —acumular páginas, saber si queda más, pedir la
 * siguiente— para que cada pantalla del panel sólo tenga que pintar `items` y
 * poner el botón de cargar más.
 *
 * El backend devuelve un cursor opaco; el cliente lo reenvía sin interpretarlo.
 */
function usePagedQuery<K extends string, T>(
  key: readonly unknown[],
  path: string,
  field: K,
  options: { staleTime?: number; refetchInterval?: number; enabled?: boolean } = {}
): PagedList<T> {
  const query = useInfiniteQuery({
    queryKey: key,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const separator = path.includes('?') ? '&' : '?';
      const url = pageParam ? `${path}${separator}cursor=${encodeURIComponent(pageParam)}` : path;
      return api.get<PagedResponse<K, T>>(url);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: options.staleTime ?? 15_000,
    refetchInterval: options.refetchInterval,
    enabled: options.enabled,
  });

  return {
    items: query.data?.pages.flatMap((page) => page[field] as T[]) ?? [],
    // El total sólo viaja en la primera página: no cambia al avanzar y contar
    // en cada petición sería gasto de más.
    total: query.data?.pages[0]?.total ?? null,
    isLoading: query.isLoading,
    error: query.error,
    hasMore: Boolean(query.hasNextPage),
    loadMore: () => void query.fetchNextPage(),
    isLoadingMore: query.isFetchingNextPage,
  };
}

export function useAdminOrders(filters: AdminOrderFilters) {
  const query = toQueryString({ ...filters });

  return usePagedQuery<'orders', Order>(
    QUERY_KEYS.adminOrders(query),
    `/admin/orders${query}`,
    'orders',
    { refetchInterval: 60_000 }
  );
}

export function useAdminOrderSearch(term: string) {
  return useQuery({
    queryKey: ['admin', 'order-search', term],
    queryFn: () => api.get<{ orders: Order[] }>(`/admin/orders/search?q=${encodeURIComponent(term)}`),
    enabled: term.trim().length >= 3,
  });
}

export interface GuestCustomerStats {
  completedOrders: number;
  totalSpentUsd: number;
  phoneNormalized: string | null;
}

export function useAdminOrder(orderId: string | undefined) {
  return useQuery({
    queryKey: QUERY_KEYS.adminOrder(orderId ?? ''),
    queryFn: () =>
      api.get<{
        order: Order;
        events: OrderEvent[];
        customer: UserProfile | null;
        guestCustomerStats?: GuestCustomerStats | null;
        playerFieldLabels: PlayerFieldLabel[];
      }>(`/admin/orders/${orderId}`),
    enabled: Boolean(orderId),
    refetchInterval: 30_000,
  });
}

/** Invalida todo lo que depende de una orden tras una acción del panel. */
function useOrderInvalidator() {
  const queryClient = useQueryClient();

  return (orderId: string) => {
    void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminOrder(orderId) });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'orders'] });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
  };
}

export interface CallProviderCheck {
  index: number;
  packageId: number | string;
  provider: string;
  providerOrderId: string | null;
  found: boolean;
  status: 'completed' | 'processing' | 'failed' | 'not_found' | 'unknown';
  rawStatus: string | null;
  message: string;
}

export interface CheckProviderStatusResponse {
  ok: boolean;
  orderId: string;
  orderCode: string;
  orderStatus: Order['status'];
  orderEstado: string | null;
  calls: CallProviderCheck[];
  summary: string;
  continuedDispatch: boolean;
}

export function useCheckOrderProviderStatus() {
  const invalidate = useOrderInvalidator();

  return useMutation({
    mutationFn: (orderId: string) =>
      api.post<CheckProviderStatusResponse>(`/admin/orders/${orderId}/check-provider-status`),
    onSuccess: (_data, orderId) => invalidate(orderId),
  });
}

export function useRetryDispatch() {
  const invalidate = useOrderInvalidator();

  return useMutation({
    mutationFn: (orderId: string) => api.post<{ order: Order }>(`/admin/orders/${orderId}/retry`),
    onSuccess: (_data, orderId) => invalidate(orderId),
  });
}

export interface RetryDispatchCallResponse {
  order: Order;
  call: DispatchCallResult | null;
  message: string;
}

export function useRetryDispatchCall() {
  const invalidate = useOrderInvalidator();

  return useMutation({
    mutationFn: ({ orderId, callIndex }: { orderId: string; callIndex: number }) =>
      api.post<RetryDispatchCallResponse>(`/admin/orders/${orderId}/retry-call`, { callIndex }),
    onSuccess: (_data, variables) => invalidate(variables.orderId),
  });
}

export function useCompleteOrder() {
  const invalidate = useOrderInvalidator();

  return useMutation({
    mutationFn: ({ orderId, note }: { orderId: string; note?: string }) =>
      api.post<{ order: Order }>(`/admin/orders/${orderId}/complete`, { note }),
    onSuccess: (_data, variables) => invalidate(variables.orderId),
  });
}

export function useCompleteCartItem() {
  const invalidate = useOrderInvalidator();

  return useMutation({
    mutationFn: ({ orderId, itemId, note }: { orderId: string; itemId: string; note?: string }) =>
      api.post<{ order: Order }>(`/admin/orders/${orderId}/items/${encodeURIComponent(itemId)}/complete`, {
        note,
      }),
    onSuccess: (_data, variables) => invalidate(variables.orderId),
  });
}

export function useRefundOrder() {
  const invalidate = useOrderInvalidator();

  return useMutation({
    mutationFn: ({
      orderId,
      toWallet,
      note,
    }: {
      orderId: string;
      toWallet: boolean;
      note?: string;
    }) => api.post<{ order: Order }>(`/admin/orders/${orderId}/refund`, { toWallet, note }),
    onSuccess: (_data, variables) => invalidate(variables.orderId),
  });
}

export function useSetOrderNote() {
  const invalidate = useOrderInvalidator();

  return useMutation({
    mutationFn: ({ orderId, note }: { orderId: string; note: string }) =>
      api.post<{ order: Order }>(`/admin/orders/${orderId}/note`, { note }),
    onSuccess: (_data, variables) => invalidate(variables.orderId),
  });
}

// --- Catálogo --------------------------------------------------------------

export function useAdminGames() {
  return useQuery({
    queryKey: QUERY_KEYS.adminGames,
    queryFn: () => api.get<{ games: Game[] }>('/admin/games'),
    staleTime: 60_000,
  });
}

export function useAdminProducts(gameId?: string) {
  return useQuery({
    queryKey: QUERY_KEYS.adminProducts(gameId),
    queryFn: () =>
      api.get<{ products: Product[] }>(`/admin/products${gameId ? `?gameId=${gameId}` : ''}`),
    staleTime: 60_000,
  });
}

function useCatalogInvalidator() {
  const queryClient = useQueryClient();

  return () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'products'] });
    void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminGames });
    // El catálogo público también cambia: hay que refrescarlo.
    void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.catalog });
    void queryClient.invalidateQueries({ queryKey: ['game'] });
  };
}

export function useSaveProduct() {
  const invalidate = useCatalogInvalidator();

  return useMutation({
    mutationFn: ({ id, data }: { id?: string; data: Record<string, unknown> }) =>
      id
        ? api.patch<{ product: Product }>(`/admin/products/${id}`, data)
        : api.post<{ product: Product }>('/admin/products', data),
    onSuccess: invalidate,
  });
}

export function useDeleteProduct() {
  const invalidate = useCatalogInvalidator();

  return useMutation({
    mutationFn: (id: string) => api.delete<{ deleted: boolean }>(`/admin/products/${id}`),
    onSuccess: invalidate,
  });
}

export function useSaveGame() {
  const invalidate = useCatalogInvalidator();

  return useMutation({
    mutationFn: ({ id, data }: { id?: string; data: Record<string, unknown> }) =>
      id
        ? api.patch<{ game: Game }>(`/admin/games/${id}`, data)
        : api.post<{ game: Game }>('/admin/games', data),
    onSuccess: invalidate,
  });
}

export function useDeleteGame() {
  const invalidate = useCatalogInvalidator();

  return useMutation({
    mutationFn: (id: string) => api.delete<{ deleted: boolean; deletedProducts?: number }>(`/admin/games/${id}`),
    onSuccess: invalidate,
  });
}

export function useReprice() {
  const invalidate = useCatalogInvalidator();

  return useMutation({
    mutationFn: (input: {
      marginPercent: number;
      gameId?: string;
      productIds?: string[];
      dryRun?: boolean;
    }) =>
      api.post<{
        updated?: number;
        dryRun?: boolean;
        changes: Array<{ id: string; name?: string; from: number; to: number }>;
      }>('/admin/products/reprice', input),
    onSuccess: (data) => {
      if (!data.dryRun) invalidate();
    },
  });
}

export function useSeedCatalog() {
  const invalidate = useCatalogInvalidator();

  return useMutation({
    mutationFn: (overwritePrices: boolean) =>
      api.post<{
        gamesCreated: number;
        gamesUpdated: number;
        productsCreated: number;
        productsUpdated: number;
        marginPercent: number;
      }>('/admin/catalog/seed', { overwritePrices }),
    onSuccess: invalidate,
  });
}

// --- Usuarios --------------------------------------------------------------

export function useAdminUsers(filters: {
  role?: string;
  search?: string;
  sort?: 'recent' | 'spent' | 'orders';
  limit?: number;
}) {
  const query = toQueryString(filters);

  return usePagedQuery<'users', UserProfile>(
    QUERY_KEYS.adminUsers(query),
    `/admin/users${query}`,
    'users',
    { staleTime: 30_000 }
  );
}

export function useAdminUser(uid: string | undefined) {
  return useQuery({
    queryKey: QUERY_KEYS.adminUser(uid ?? ''),
    queryFn: () =>
      api.get<{
        profile: UserProfile;
        orders: Order[];
        inferredOrderPhone?: string | null;
      }>(`/admin/users/${uid}`),
    enabled: Boolean(uid),
  });
}

function useUserInvalidator() {
  const queryClient = useQueryClient();

  return (uid: string) => {
    void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminUser(uid) });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
  };
}

export function useSetUserRole() {
  const invalidate = useUserInvalidator();

  return useMutation({
    mutationFn: ({ uid, role }: { uid: string; role: 'user' | 'staff' | 'admin' }) =>
      api.post<{ profile: UserProfile }>(`/admin/users/${uid}/role`, { role }),
    onSuccess: (_data, variables) => invalidate(variables.uid),
  });
}

export function useBanUser() {
  const invalidate = useUserInvalidator();

  return useMutation({
    mutationFn: ({ uid, banned, reason }: { uid: string; banned: boolean; reason?: string }) =>
      api.post<{ profile: UserProfile }>(`/admin/users/${uid}/ban`, { banned, reason }),
    onSuccess: (_data, variables) => invalidate(variables.uid),
  });
}

export function useAdjustWallet() {
  const invalidate = useUserInvalidator();

  return useMutation({
    mutationFn: ({ uid, deltaUsd, reason }: { uid: string; deltaUsd: number; reason: string }) =>
      api.post<{ walletBalanceUsd: number }>(`/admin/users/${uid}/wallet`, { deltaUsd, reason }),
    onSuccess: (_data, variables) => invalidate(variables.uid),
  });
}

export function useNotifyUser() {
  return useMutation({
    mutationFn: ({
      uid,
      title,
      body,
      link,
    }: {
      uid: string;
      title: string;
      body: string;
      link?: string;
    }) => api.post<{ sent: boolean }>(`/admin/users/${uid}/notify`, { title, body, link }),
  });
}

export function useRegistrationRequests(status: 'pending' | 'approved' | 'rejected' | 'all' = 'pending') {
  return useQuery({
    queryKey: QUERY_KEYS.adminRegistrationRequests(status),
    queryFn: () =>
      api.get<{ requests: RegistrationRequest[]; pendingCount: number }>(
        `/admin/registration-requests?status=${status}`
      ),
    staleTime: 15_000,
  });
}

export function useApproveRegistrationRequest() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (requestId: string) =>
      api.post<{ request: RegistrationRequest; uid: string }>(
        `/admin/registration-requests/${requestId}/approve`
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'registration-requests'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    },
  });
}

export function useRejectRegistrationRequest() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ requestId, blockIp }: { requestId: string; blockIp?: boolean }) =>
      api.post<{ request: RegistrationRequest; blockedIp: string | null }>(
        `/admin/registration-requests/${requestId}/reject`,
        { blockIp: Boolean(blockIp) }
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'registration-requests'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    },
  });
}

// --- Configuración ---------------------------------------------------------

export function useAdminConfig() {
  return useQuery({
    queryKey: QUERY_KEYS.adminConfig,
    queryFn: () => api.get<{ config: AppConfig }>('/admin/config'),
    staleTime: 30_000,
  });
}

function useConfigInvalidator() {
  const queryClient = useQueryClient();

  return () => {
    clearDailyConfigCache();
    void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminConfig });
    // La tienda pública lee su propia copia de la configuración.
    void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.config });
    void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.catalog });
  };
}

export function useUpdateConfig() {
  const invalidate = useConfigInvalidator();

  return useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      api.patch<{ config: AppConfig }>('/admin/config', patch),
    onSuccess: invalidate,
  });
}

export interface CheckCentralOneMaintenanceResponse {
  state: CentralOneMaintenanceState;
  changed: boolean;
  previousActive: boolean;
  probeOutcome: 'up' | 'down_immediate' | 'down_transient';
  manualMaintenanceMode: boolean;
  maintenanceModeChanged: boolean;
  maintenanceSource: MaintenanceSource;
  autoSyncCentralOneMaintenance: boolean;
  effectiveMaintenanceMode: boolean;
  monitoredUrl: string;
  config: AppConfig;
}

export function useCheckCentralOneMaintenance() {
  const queryClient = useQueryClient();
  const invalidate = useConfigInvalidator();

  return useMutation({
    mutationFn: () =>
      api.post<CheckCentralOneMaintenanceResponse>('/admin/maintenance/check-central-one'),
    onSuccess: (data) => {
      if (data?.config) {
        queryClient.setQueryData(QUERY_KEYS.adminConfig, { config: data.config });
      }
      invalidate();
    },
  });
}

export function useAdminChatbotConfig() {
  return useQuery({
    queryKey: ['admin', 'chatbot-config'],
    queryFn: () => api.get<{ config: AdminDualBotConfig; configured: boolean }>('/admin/chatbot/config'),
    staleTime: 30_000,
  });
}

export function useUpdateChatbotConfig() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (config: AdminDualBotConfig) =>
      api.patch<{ config: AdminDualBotConfig }>('/admin/chatbot/config', config),
    onSuccess: async () => {
      clearDailyConfigCache();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin', 'chatbot-config'] }),
        queryClient.invalidateQueries({ queryKey: QUERY_KEYS.config }),
      ]);
    },
  });
}

export function useSetRate() {
  const invalidate = useConfigInvalidator();

  return useMutation({
    mutationFn: (value: number) =>
      api.post<{ previous: number; current: number }>('/admin/config/rate', { value }),
    onSuccess: invalidate,
  });
}

export function useSetRateAuto() {
  const invalidate = useConfigInvalidator();

  return useMutation({
    mutationFn: (input: { autoRefresh: boolean; markupPercent?: number }) =>
      api.post<{ rate: AppConfig['rate'] }>('/admin/config/rate/auto', input),
    onSuccess: invalidate,
  });
}

export function useRefreshRate() {
  const invalidate = useConfigInvalidator();

  return useMutation({
    mutationFn: () =>
      api.post<{ updated: boolean; previous: number; current: number; reason: string }>(
        '/admin/config/rate/refresh'
      ),
    onSuccess: invalidate,
  });
}

export function useRateHistory() {
  return useQuery({
    queryKey: QUERY_KEYS.adminRateHistory,
    queryFn: () =>
      api.get<{
        history: Array<{
          id: string;
          value: number;
          previous: number;
          source: string;
          createdAt: unknown;
        }>;
      }>('/admin/config/rate/history'),
    staleTime: 60_000,
  });
}

// --- Cupones ---------------------------------------------------------------

export function useAdminCoupons() {
  return useQuery({
    queryKey: QUERY_KEYS.adminCoupons,
    queryFn: () => api.get<{ coupons: Coupon[] }>('/admin/coupons'),
    staleTime: 60_000,
  });
}

export function useSaveCoupon() {
  const queryClient = useQueryClient();

  return useMutation({
    // Crear devuelve `{ code }` y editar devuelve `{ coupon }`: se unifica el
    // tipo para que la mutación tenga una sola firma.
    mutationFn: ({ code, data }: { code?: string; data: Record<string, unknown> }) =>
      code
        ? api.patch<{ coupon?: Coupon; code?: string }>(`/admin/coupons/${code}`, data)
        : api.post<{ coupon?: Coupon; code?: string }>('/admin/coupons', data),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminCoupons });
    },
  });
}

export function useDeleteCoupon() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (code: string) => api.delete<{ deleted: boolean }>(`/admin/coupons/${code}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminCoupons });
    },
  });
}

// --- Soporte y bitácora ----------------------------------------------------

export function useAdminTickets(status?: string) {
  return usePagedQuery<'tickets', Ticket>(
    QUERY_KEYS.adminTickets(status),
    `/admin/tickets${status ? `?status=${status}` : ''}`,
    'tickets',
    { staleTime: 30_000, refetchInterval: 60_000 }
  );
}

export function useSetTicketStatus() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'open' | 'pending' | 'closed' }) =>
      api.post<{ updated: boolean }>(`/admin/tickets/${id}/status`, { status }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'tickets'] });
    },
  });
}

export function useAuditLogs(filters: { action?: string; actorUid?: string; limit?: number }) {
  const query = toQueryString(filters);

  return usePagedQuery<'logs', AuditLog>(
    QUERY_KEYS.adminLogs(query),
    `/admin/logs${query}`,
    'logs',
    { staleTime: 30_000 }
  );
}

// --- Avisos al equipo ------------------------------------------------------

export function useAdminAlerts(options: { onlyUnread?: boolean; limit?: number } = {}) {
  const query = toQueryString(options);

  const page = usePagedQuery<'alerts', AdminAlert>(
    QUERY_KEYS.adminAlerts(query),
    `/admin/alerts${query}`,
    'alerts',
    {
      staleTime: 20_000,
      // El objetivo de un aviso es llegar pronto: en el panel abierto se
      // refresca cada minuto, aparte del empuje por Telegram o webhook.
      refetchInterval: 60_000,
    }
  );

  // El contador de no leídos alimenta la insignia del menú, así que se expone
  // aparte de la lista.
  const unread = useQuery({
    queryKey: [...QUERY_KEYS.adminAlerts(query), 'unread'],
    queryFn: () => api.get<{ unread: number }>('/admin/alerts?limit=1'),
    staleTime: 20_000,
    refetchInterval: 60_000,
  });

  return { ...page, unread: unread.data?.unread ?? 0 };
}

function useAlertsInvalidator() {
  const queryClient = useQueryClient();
  return () => void queryClient.invalidateQueries({ queryKey: ['admin', 'alerts'] });
}

export function useMarkAlertsRead() {
  const invalidate = useAlertsInvalidator();

  return useMutation({
    mutationFn: () => api.post<{ marked: number }>('/admin/alerts/read-all'),
    onSuccess: invalidate,
  });
}

export function useMarkAlertRead() {
  const invalidate = useAlertsInvalidator();

  return useMutation({
    mutationFn: (id: string) => api.post<{ read: boolean }>(`/admin/alerts/${id}/read`),
    onSuccess: invalidate,
  });
}

/** Chats a los que el bot puede escribir; evita buscar el `chat_id` a mano. */
export function useTelegramChats() {
  return useMutation({
    mutationFn: () =>
      api.get<{
        ok: boolean;
        botName: string | null;
        chats: Array<{ id: string; name: string; type: string }>;
        message: string | null;
      }>('/admin/alerts/telegram/chats'),
  });
}

export function useTestAlert() {
  const invalidate = useAlertsInvalidator();

  return useMutation({
    mutationFn: () =>
      api.post<{ sent: boolean; delivery: AdminAlert['delivery'] | null }>('/admin/alerts/test'),
    onSuccess: invalidate,
  });
}

// --- Correo al cliente -----------------------------------------------------

export function useEmailStatus() {
  return useQuery({
    queryKey: QUERY_KEYS.adminEmail,
    queryFn: () =>
      api.get<{
        enabled: boolean;
        configured: boolean;
        fromAddress: string;
        reachable: boolean;
        message: string | null;
      }>('/admin/email/status'),
    staleTime: 120_000,
  });
}

export function useTestEmail() {
  return useMutation({
    mutationFn: (input: {
      kind?: 'payment_verified' | 'delivered' | 'dispatch_failed';
      orderId?: string;
    }) => api.post<{ sent: boolean; to: string; orderCode: string }>('/admin/email/test', input),
  });
}

// --- Cuenta del administrador ----------------------------------------------

/** Cambia el correo con el que entra el administrador que tiene la sesión abierta. */
export function useChangeAdminEmail() {
  return useMutation({
    mutationFn: (email: string) => api.post<{ email: string }>('/admin/account/email', { email }),
  });
}

// --- Cartera de un usuario -------------------------------------------------

export function useAdminUserWallet(uid: string | undefined) {
  return useQuery({
    queryKey: QUERY_KEYS.adminUserWallet(uid ?? ''),
    queryFn: () =>
      api.get<{ balanceUsd: number; transactions: WalletTransaction[] }>(
        `/admin/users/${uid}/wallet`
      ),
    enabled: Boolean(uid),
    staleTime: 30_000,
  });
}

// ---------------------------------------------------------------------------
// Niveles de fidelidad
// ---------------------------------------------------------------------------

export function useAdminTiers() {
  return useQuery({
    queryKey: QUERY_KEYS.adminTiers,
    queryFn: () =>
      api.get<{ tiers: TierDefinition[]; nonDirectPricing?: NonDirectPricingRule }>('/admin/tiers'),
    staleTime: 60_000,
  });
}

export interface NonDirectRepriceResult {
  dryRun: boolean;
  rule: NonDirectPricingRule;
  rate: number;
  evaluated: number;
  updated: number;
  skippedLocked: number;
  affectedGames: number;
  byFamily: Record<string, { skus: number; updated: number }>;
  byGame: Array<{
    gameId: string;
    gameName: string;
    family: string;
    skus: number;
    updated: number;
    minPriceUsd: number | null;
  }>;
}

export function useSaveNonDirectPricing() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (rule: NonDirectPricingRule) =>
      api.put<{ nonDirectPricing: NonDirectPricingRule }>('/admin/non-direct-pricing', rule),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminTiers });
    },
  });
}

export function useRepriceNonDirectProducts() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: { dryRun?: boolean; rule?: NonDirectPricingRule }) =>
      api.post<NonDirectRepriceResult>('/admin/non-direct-pricing/reprice', input),
    onSuccess: (_data, vars) => {
      if (!vars.dryRun) {
        void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminTiers });
        void queryClient.invalidateQueries({ queryKey: ['admin', 'products'] });
        void queryClient.invalidateQueries({ queryKey: ['catalog'] });
      }
    },
  });
}

export function useSaveTiers() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (tiers: TierDefinition[]) =>
      api.put<{ tiers: TierDefinition[] }>('/admin/tiers', { tiers }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminTiers });
      // La tienda lee la escalera de `/config`: sin esto, el cliente seguiría
      // viendo los umbrales viejos hasta que caduque su caché.
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.config });
    },
  });
}

export interface TierRecalculation {
  total: number;
  changed: Array<{
    uid: string;
    email: string | null;
    totalSpentUsd: number;
    from: UserTier | null;
    to: UserTier;
    discountFrom: number;
    discountTo: number;
  }>;
}

/** Recalcula el nivel de todos los perfiles. Con `dryRun` sólo simula. */
export function useRecalculateTiers() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (dryRun: boolean) =>
      api.post<TierRecalculation>('/admin/tiers/recalculate', { dryRun }),
    onSuccess: (_data, dryRun) => {
      if (!dryRun) void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    },
  });
}

// ---------------------------------------------------------------------------
// Creadores de contenido
// ---------------------------------------------------------------------------

export function useAdminCreators() {
  return usePagedQuery<'creators', Creator>(
    QUERY_KEYS.adminCreators,
    '/admin/creators?limit=50',
    'creators',
    { staleTime: 30_000 }
  );
}

export function useAdminCreator(uid: string | undefined) {
  return useQuery({
    queryKey: QUERY_KEYS.adminCreator(uid ?? ''),
    queryFn: () =>
      api.get<{ creator: Creator; commissions: CommissionEntry[]; total?: number }>(
        `/admin/creators/${uid}`
      ),
    enabled: Boolean(uid),
    staleTime: 30_000,
  });
}

/** Alta, edición o baja del creador desde la ficha del usuario. */
export function useSaveCreator(uid: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: Record<string, unknown> | null) =>
      data === null
        ? api.delete<{ creator: Creator }>(`/admin/users/${uid}/creator`)
        : api.post<{ creator: Creator }>(`/admin/users/${uid}/creator`, data),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminUser(uid) });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminCreators });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminCreator(uid) });
    },
  });
}

export function usePayCreator(uid: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () =>
      api.post<{ payoutId: string; amountUsd: number; entries: number; hasMore: boolean }>(
        `/admin/creators/${uid}/payout`
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminCreator(uid) });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminCreators });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminUser(uid) });
    },
  });
}

// ---------------------------------------------------------------------------
// Modales de la tienda
// ---------------------------------------------------------------------------

export function useAdminModals() {
  return useQuery({
    queryKey: QUERY_KEYS.adminModals,
    queryFn: () => api.get<{ modals: StoreModal[] }>('/admin/modals'),
    staleTime: 30_000,
  });
}

export function useSaveModal() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, data }: { id?: string; data: Record<string, unknown> }) =>
      id
        ? api.patch<{ modal: StoreModal }>(`/admin/modals/${id}`, data)
        : api.post<{ modal: StoreModal }>('/admin/modals', data),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminModals });
      // La tienda los cachea media hora: sin esto el cambio no se vería.
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.modals });
    },
  });
}

export function useDeleteModal() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => api.delete<{ deleted: boolean }>(`/admin/modals/${id}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminModals });
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.modals });
    },
  });
}

// ---------------------------------------------------------------------------
// Control de Caja en Bs por Cuenta Bancaria (`bankLedger`)
// ---------------------------------------------------------------------------

export function useAdminBankLedger(filters: {
  accountKey?: string;
  from?: string;
  to?: string;
  valuationDate?: string;
}) {
  const params = new URLSearchParams();
  if (filters.accountKey) params.set('accountKey', filters.accountKey);
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (filters.valuationDate) params.set('valuationDate', filters.valuationDate);
  const query = params.toString();
  const suffix = query ? `?${query}` : '';

  return useQuery({
    queryKey: QUERY_KEYS.adminBankLedger(query || 'default'),
    queryFn: () => api.get<BankLedgerQueryResult>(`/admin/bank-ledger${suffix}`),
    staleTime: 15_000,
  });
}

export function useUpsertBcvRate() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ dateKey, rate }: { dateKey: string; rate: number }) =>
      api.put<{ rate: BcvRateRecord }>(`/admin/bank-ledger/bcv-rates/${dateKey}`, { rate }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'bank-ledger'] });
    },
  });
}

export function useCreateBankWithdrawal() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: {
      accountKey: string;
      amountBs: number;
      note: string;
      reference?: string | null;
    }) =>
      api.post<{ entry: BankLedgerEntry; report: BankLedgerQueryResult }>(
        '/admin/bank-ledger/withdrawals',
        input
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'bank-ledger'] });
    },
  });
}

export function useDeleteBankWithdrawal() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) =>
      api.delete<{ deleted: boolean; id: string }>(`/admin/bank-ledger/withdrawals/${id}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'bank-ledger'] });
    },
  });
}

// ---------------------------------------------------------------------------
// Inventario de cuentas instantáneas (ej. Muse IA)
// ---------------------------------------------------------------------------

export interface InventoryKpis {
  total: number;
  available: number;
  inUse: number;
  disabled: number;
}

export function useAdminInventory(params: {
  status?: AccountInventoryStatus;
  serviceName?: string;
  q?: string;
  limit?: number;
  enabled?: boolean;
} = {}) {
  const query = new URLSearchParams();
  if (params.status) query.set('status', params.status);
  if (params.serviceName) query.set('serviceName', params.serviceName);
  if (params.q) query.set('q', params.q);
  if (params.limit) query.set('limit', String(params.limit));
  const qs = query.toString();

  return useQuery({
    queryKey: QUERY_KEYS.adminInventory(qs || 'all'),
    queryFn: () =>
      api.get<{
        items: AccountInventoryItem[];
        kpis: InventoryKpis;
        services: string[];
      }>(`/admin/inventory${qs ? `?${qs}` : ''}`),
    enabled: params.enabled !== false,
    staleTime: 15_000,
  });
}

export function useCreateInventoryAccounts() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      serviceName: string;
      assignedTo?: string | null;
      status?: 'available' | 'in_use' | 'disabled';
      email?: string;
      password?: string;
      emailPassword?: string | null;
      notes?: string | null;
      rawText?: string;
    }) =>
      api.post<{
        createdCount: number;
        created: AccountInventoryItem[];
        skippedDuplicates: Array<{ email: string; serviceName: string; reason: string }>;
        invalid: Array<{ line: string; reason: string }>;
      }>('/admin/inventory', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'inventory'] });
    },
  });
}

export function useUpdateInventoryAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...patch
    }: {
      id: string;
      serviceName?: string;
      email?: string;
      password?: string;
      emailPassword?: string | null;
      assignedTo?: string | null;
      notes?: string | null;
      status?: 'available' | 'in_use' | 'disabled';
    }) => api.patch<{ item: AccountInventoryItem }>(`/admin/inventory/${id}`, patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'inventory'] });
    },
  });
}

export function useDeleteInventoryAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.delete<{ deleted: boolean }>(`/admin/inventory/${id}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'inventory'] });
    },
  });
}

// ---------------------------------------------------------------------------
// Verificador de Pagos / Venta Directa
// ---------------------------------------------------------------------------

export type DirectSalePaymentMethod = 'pago_movil' | 'binance' | 'efectivo' | 'otro';
export type DirectSaleCostCurrency = 'USD' | 'BS';

export interface CheckAdminPaymentResponse {
  verified: boolean;
  found: boolean;
  alreadyUsed: boolean;
  isNew: boolean;
  account?: 'bdv' | 'binance';
  conflictSource?: 'paymentRefs' | 'orders' | 'bankLedger' | null;
  existingOrderId: string | null;
  existingOrderCode: string | null;
  existingLedgerId?: string | null;
  isOrphanLedger?: boolean;
  ledgerAmountBs?: number | null;
  ledgerAccountKey?: string | null;
  pabiloPaymentId?: string | null;
  bankReferenceId?: string | null;
  amountBs: number | null;
  amountUsd: number | null;
  amountUsdt?: number | null;
  bank: string | null;
  date: string;
  reference: string;
  exchangeRate: number;
  message: string;
}

export interface LookupAdminCustomerResponse {
  found: boolean;
  matchedBy: 'email' | 'phone' | null;
  user: {
    uid: string;
    email: string | null;
    displayName: string | null;
    phone: string | null;
  } | null;
}

export interface DirectSaleRecentItem {
  id: string;
  code: string;
  productName: string;
  paymentMethod: DirectSalePaymentMethod;
  paymentReference: string | null;
  pabiloVerified: boolean;
  salePriceBs: number;
  salePriceUsd: number;
  costUsd: number;
  costBs: number;
  profitUsd: number;
  profitBs: number;
  marginPct: number;
  exchangeRate: number;
  customerLinked: boolean;
  userId: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  customerName: string | null;
  notes: string | null;
  createdAtMs: number;
}

export interface DirectSaleRecentResponse {
  items: DirectSaleRecentItem[];
  totals: {
    count: number;
    revenueBs: number;
    revenueUsd: number;
    costUsd: number;
    costBs: number;
    profitBs: number;
    profitUsd: number;
  };
}

export interface RegisterAdminDirectSaleInput {
  productName: string;
  notes?: string | null;
  paymentMethod: DirectSalePaymentMethod;
  paymentReference?: string | null;
  skipBankVerification?: boolean;
  salePriceBs?: number | null;
  salePriceUsd?: number | null;
  costAmount: number;
  costCurrency: DirectSaleCostCurrency;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerName?: string | null;
}

export interface RegisterAdminDirectSaleResponse {
  order: {
    id: string;
    code: string;
    status: string;
    productName: string;
    userId: string | null;
    paymentReference: string | null;
  };
  financials: {
    exchangeRate: number;
    salePriceBs: number;
    salePriceUsd: number;
    costUsd: number;
    costBs: number;
    profitUsd: number;
    profitBs: number;
    marginPct: number;
  };
  customerLookup: LookupAdminCustomerResponse;
  bankLedgerRecorded: boolean;
}

export function useAdminPaymentVerifierRecent(limit = 20) {
  return useQuery({
    queryKey: [...QUERY_KEYS.adminPaymentVerifierRecent, limit],
    queryFn: () =>
      api.get<DirectSaleRecentResponse>(`/admin/payment-verifier/recent?limit=${limit}`),
    staleTime: 15_000,
  });
}

export function checkAdminPayment(input: {
  reference: string;
  expectedAmountBs?: number | null;
  date?: string | null;
  account?: 'bdv' | 'binance';
}) {
  return api.post<CheckAdminPaymentResponse>('/admin/payment-verifier/check', input);
}

export function lookupAdminPaymentCustomer(params: { email?: string; phone?: string }) {
  const qs = new URLSearchParams();
  if (params.email?.trim()) qs.set('email', params.email.trim());
  if (params.phone?.trim()) qs.set('phone', params.phone.trim());
  return api.get<LookupAdminCustomerResponse>(
    `/admin/payment-verifier/lookup-customer?${qs.toString()}`
  );
}

export function useRegisterAdminDirectSale() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RegisterAdminDirectSaleInput) =>
      api.post<RegisterAdminDirectSaleResponse>('/admin/payment-verifier/register', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminPaymentVerifierRecent });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'orders'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'bank-ledger'] });
    },
  });
}

// ---------------------------------------------------------------------------
// Contingencia Bancaria / Ventas manuales (quema de refs, rescate, orden manual)
// ---------------------------------------------------------------------------

export type ManualDispatchMode = 'auto_dispatch' | 'mark_completed_only';
export type ManualItemMode = 'catalog' | 'custom';
export type ManualLedgerMode = 'create_new' | 'link_existing' | 'none';
export type ManualOrderSource = 'whatsapp' | 'web' | 'transferencia' | 'manual_admin';
export type ManualInitialStatus = 'completed' | 'awaiting_manual';

export interface LinkableBankLedgerItem {
  id: string;
  type: 'inflow';
  accountKey: string;
  accountLabel: string;
  bankCode: string;
  bankName: string;
  cedula: string;
  phone: string;
  amountBs: number;
  source: string;
  orderId: string | null;
  orderCode: string | null;
  reference: string | null;
  note: string | null;
  bcvRateSnapshot?: number | null;
  createdAt: unknown;
  createdBy: string | null;
}

export interface LinkableBankLedgerResponse {
  items: LinkableBankLedgerItem[];
  total: number;
}

export function useLinkableBankLedger(query: string, enabled: boolean) {
  const clean = query.trim();
  const params = new URLSearchParams();
  if (clean) params.set('q', clean);
  params.set('limit', '25');
  const suffix = params.toString();

  return useQuery({
    queryKey: QUERY_KEYS.adminBankLedgerLinkable(clean || 'recent'),
    queryFn: () =>
      api.get<LinkableBankLedgerResponse>(`/admin/bank-ledger/linkable?${suffix}`),
    enabled,
    staleTime: 10_000,
  });
}

export interface BurnPaymentReferenceInput {
  reference: string;
  alternateReferences?: string[];
  amountBs: number;
  bankAccountId?: string | null;
  note?: string | null;
  orderCode?: string | null;
}

export interface BurnPaymentReferenceResponse {
  burned: true;
  reference: string;
  alternateReferences?: string[];
  rawReference: string;
  lockIds: string[];
  amountBs: number;
  bankAccountId: string;
  bankLabel: string;
  orderCode: string | null;
  note: string | null;
  source: string;
  burnedBy: string;
  burnedAt: unknown;
}

export interface ManualApproveOrderInput {
  orderId: string;
  reference: string;
  amountBs?: number | null;
  bankAccountId?: string | null;
  dispatchMode: ManualDispatchMode;
  note?: string | null;
}

export interface ManualApproveOrderResponse {
  order: Order;
  reference: string;
  lockIds: string[];
  amountBs: number;
  bankAccountId: string;
  bankLabel: string;
  dispatchMode: ManualDispatchMode;
  bankLedgerRecorded: boolean;
  dispatched: boolean;
}

export interface ManualCreateOrderInput {
  itemMode?: ManualItemMode;
  userId?: string | null;
  userQuery?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  gameId?: string | null;
  productId?: string | null;
  customGameId?: string | null;
  customGameName?: string | null;
  customProductName?: string | null;
  targetPayload?: string | null;
  playerFields?: Record<string, string>;
  quantity?: number;
  priceUsd?: number | null;
  costUsd?: number | null;
  saleAmountBs?: number | null;
  paidBs?: number | null;
  amountBs?: number | null;
  markOverpaymentAsPendingRefund?: boolean;
  source?: ManualOrderSource | null;
  ledgerMode?: ManualLedgerMode;
  existingLedgerId?: string | null;
  paymentMethod?: 'pagomovil_bdv' | 'transfer' | 'binance_pay' | 'wallet' | null;
  paymentLabel?: string | null;
  reference?: string | null;
  alternateReferences?: string[];
  bankAccountId?: string | null;
  verifyWithPabilo?: boolean;
  preverifiedPabilo?: {
    pabiloPaymentId?: string | null;
    bankReferenceId?: string | null;
  } | null;
  initialStatus?: ManualInitialStatus | null;
  dispatchMode?: ManualDispatchMode;
  note?: string | null;
}

export interface ManualPabiloVerificationResult {
  attempted: boolean;
  verified: boolean;
  pabiloPaymentId: string | null;
  bankReferenceId: string | null;
}

export interface ManualCreateOrderResponse {
  order: Order;
  itemMode: ManualItemMode;
  source: string;
  ledgerMode: ManualLedgerMode;
  reference: string;
  alternateReferences: string[];
  lockIds: string[];
  lockedReferences: string[];
  relinkedLockIds: string[];
  pabiloVerification: ManualPabiloVerificationResult;
  amountBs: number;
  saleAmountBs: number;
  paidBs: number;
  overpaymentBs: number;
  pendingRefundBs: number | null;
  priceUsd: number;
  costUsd: number;
  profitUsd: number;
  bankAccountId: string;
  bankLabel: string;
  initialStatus: ManualInitialStatus | 'paid';
  dispatchMode: ManualDispatchMode;
  bankLedgerRecorded: boolean;
  bankLedgerLinked: boolean;
  linkedLedgerId: string | null;
  dispatched: boolean;
  customerMatched: boolean;
  customerMatchedBy: 'uid' | 'email' | 'phone' | null;
  matchedCatalogGame: boolean;
}

export function useBurnPaymentReference() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: BurnPaymentReferenceInput) =>
      api.post<BurnPaymentReferenceResponse>('/admin/payments/burn-reference', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminLogs('default') });
    },
  });
}

export function useManualApproveOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ orderId, ...body }: ManualApproveOrderInput) =>
      api.post<ManualApproveOrderResponse>(`/admin/orders/${orderId}/manual-approve`, body),
    onSuccess: (data, variables) => {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminOrder(variables.orderId) });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'orders'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'bank-ledger'] });
      if (data.order?.id && data.order.id !== variables.orderId) {
        void queryClient.invalidateQueries({ queryKey: QUERY_KEYS.adminOrder(data.order.id) });
      }
    },
  });
}

export function useManualCreateOrder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ManualCreateOrderInput) =>
      api.post<ManualCreateOrderResponse>('/admin/orders/manual-create', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'orders'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'overview'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'bank-ledger'] });
    },
  });
}
