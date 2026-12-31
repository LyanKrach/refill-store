/** Consultas del catálogo público. */
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { QUERY_KEYS } from '@/lib/constants';
import { syncRateFromServerResponse } from '@/lib/dailyRateCache';
import type { CatalogResponse, GameCatalogResponse, ProductResponse, PublicProduct } from '@/types/models';

/**
 * Sin polling constante: el backend cachea catálogo y tasa por ciclo diario
 * (invalidando de inmediato ante ediciones del Admin) y usa ETag/304.
 */
const CATALOG_OPTIONS = {
  staleTime: 10 * 60_000,
  refetchOnWindowFocus: false,
} as const;

export function useCatalog() {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: QUERY_KEYS.catalog,
    queryFn: async () => {
      const data = await api.get<CatalogResponse>('/catalog', { anonymous: true });
      syncRateFromServerResponse(data.rate, queryClient);
      return data;
    },
    ...CATALOG_OPTIONS,
  });
}

/** Catálogo completo de una familia, consultado al entrar en «Ver todos». */
export function useFamilyCatalog(
  family: 'topup' | 'gift_card' | 'game_key' | 'streaming' | 'ia' | undefined,
  pageSize = 30,
  enabled = true,
  search = ''
) {
  const queryClient = useQueryClient();
  const query = useInfiniteQuery({
    queryKey: ['catalog', 'family', family ?? '', pageSize, search],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams({ family: family ?? '', limit: String(pageSize) });
      if (search.length >= 2) params.set('search', search);
      if (pageParam) params.set('cursor', pageParam);
      const data = await api.get<CatalogResponse>(`/catalog?${params.toString()}`, {
        anonymous: true,
      });
      syncRateFromServerResponse(data.rate, queryClient);
      return data;
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: Boolean(family && enabled),
    ...CATALOG_OPTIONS,
  });
  return {
    ...query,
    data: query.data ? {
      ...query.data.pages[0],
      games: query.data.pages.flatMap((page) => page.games),
      nextCursor: query.data.pages[query.data.pages.length - 1]?.nextCursor ?? null,
    } : undefined,
    loadMore: () => void query.fetchNextPage(),
    hasMore: Boolean(query.hasNextPage),
    isLoadingMore: query.isFetchingNextPage,
  };
}

export function useGameCatalog(slug: string | undefined) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: QUERY_KEYS.game(slug ?? ''),
    queryFn: async () => {
      const data = await api.get<GameCatalogResponse>(`/games/${slug}`, { anonymous: true });
      syncRateFromServerResponse(data.rate, queryClient);
      return data;
    },
    enabled: Boolean(slug),
    ...CATALOG_OPTIONS,
  });
}

/**
 * Busca un producto en el catálogo completo.
 * El checkout entra por URL directa (`/comprar/:productId`), así que necesita
 * resolver el producto sin haber pasado por la página del juego.
 */
export function useProduct(productId: string | undefined) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['product', productId ?? ''],
    queryFn: async () => {
      const data = await api.get<ProductResponse>(`/products/${encodeURIComponent(productId ?? '')}`, { anonymous: true });
      syncRateFromServerResponse(data.rate, queryClient);
      return data;
    },
    enabled: Boolean(productId),
    ...CATALOG_OPTIONS,
  });

  return {
    product: query.data?.product,
    game: query.data?.game,
    rate: query.data?.rate ?? 0,
    isLoading: query.isLoading,
    error: query.error,
    /** El catálogo cargó pero ese producto no existe o está inactivo. */
    notFound: !query.isLoading && !query.error && Boolean(productId) && !query.data?.product,
  };
}

/**
 * Agrupa los productos de un juego en las dos categorías del documento.
 *
 * No reordena: el catálogo llega ya ordenado de menor a mayor cantidad desde el
 * servidor, y `filter` respeta ese orden. Volver a ordenarlo aquí por
 * `sortOrder` era justamente lo que devolvía los combos nuevos al final de la
 * lista.
 */
export function groupProducts(products: PublicProduct[]) {
  return {
    automatic: products.filter((product) => product.fulfillment === 'auto'),
    manual: products.filter((product) => product.fulfillment === 'manual'),
  };
}
