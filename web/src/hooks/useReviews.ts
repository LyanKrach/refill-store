import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { QUERY_KEYS } from '@/lib/constants';
import { useAuth } from '@/providers/AuthProvider';

export interface PublicReviewItem {
  id: string;
  authorName: string;
  rating: number;
  comment: string | null;
  gameName: string;
  productName: string;
  verifiedPurchase: true;
  updatedAt: string;
}

export interface PublicReviewsStats {
  averageRating: number;
  totalReviews: number;
  distribution: { 5: number; 4: number; 3: number; 2: number; 1: number };
}

export interface PublicReviewsResponse {
  stats: PublicReviewsStats;
  items: PublicReviewItem[];
  nextCursor: string | null;
}

export interface OrderReviewState {
  myReview: {
    rating: number;
    comment: string | null;
    updatedAt: string;
  } | null;
  orderFeedback: {
    message: string;
    createdAt: string;
  } | null;
}

export interface AdminReviewItem {
  userId: string;
  authorName: string;
  rating: number;
  comment: string | null;
  lastOrderId: string;
  lastOrderCode: string;
  gameName: string;
  productName: string;
  hiddenByAdmin: boolean;
  hiddenReason: string | null;
  verifiedPurchase: true;
  createdAt: string;
  updatedAt: string;
}

export interface AdminFeedbackItem {
  orderId: string;
  orderCode: string;
  userId: string;
  authorName: string;
  gameName: string;
  productName: string;
  message: string;
  read: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AdminReviewsCounts {
  totalPublic: number;
  totalHidden: number;
  unreadSuggestions: number;
}

export interface AdminReviewsResponse<T> {
  tab: 'reviews' | 'suggestions';
  counts: AdminReviewsCounts;
  items: T[];
  nextCursor: string | null;
}

export function usePublicReviews(limit = 6) {
  const query = useInfiniteQuery({
    queryKey: QUERY_KEYS.reviews(`limit-${limit}`),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (pageParam) qs.set('cursor', pageParam);
      return api.get<PublicReviewsResponse>(`/reviews?${qs.toString()}`, {
        anonymous: true,
      });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: 60_000,
  });

  const stats = query.data?.pages[0]?.stats ?? null;
  const items = query.data?.pages.flatMap((p) => p.items) ?? [];

  return {
    stats,
    items,
    isLoading: query.isLoading,
    hasMore: Boolean(query.hasNextPage),
    loadMore: () => void query.fetchNextPage(),
    isLoadingMore: query.isFetchingNextPage,
  };
}

export function useOrderReviewState(orderId: string | undefined, enabled = true) {
  const { user } = useAuth();
  return useQuery({
    queryKey: QUERY_KEYS.orderReviewState(orderId ?? ''),
    queryFn: () => api.get<OrderReviewState>(`/orders/${orderId}/review-state`),
    enabled: Boolean(user && orderId && enabled),
    staleTime: 30_000,
  });
}

export function useSubmitOrderReview(orderId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      rating?: number;
      comment?: string | null;
      privateFeedback?: string | null;
    }) => api.post<OrderReviewState>(`/orders/${orderId}/review`, input),
    onSuccess: (data) => {
      if (orderId) {
        queryClient.setQueryData(QUERY_KEYS.orderReviewState(orderId), data);
      }
      void queryClient.invalidateQueries({ queryKey: ['reviews'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'reviews'] });
    },
  });
}

export function useAdminReviews(params: {
  tab: 'reviews' | 'suggestions';
  visibility?: 'all' | 'public' | 'hidden';
  onlyUnread?: boolean;
  rating?: number | null;
  limit?: number;
  enabled?: boolean;
}) {
  const { user, isAdmin } = useAuth();
  const limit = params.limit ?? 30;
  const qs = new URLSearchParams({
    tab: params.tab,
    limit: String(limit),
  });
  if (params.tab === 'reviews') {
    if (params.visibility) qs.set('visibility', params.visibility);
    if (params.rating) qs.set('rating', String(params.rating));
  } else if (params.onlyUnread) {
    qs.set('onlyUnread', 'true');
  }
  const key = qs.toString();

  return useQuery({
    queryKey: QUERY_KEYS.adminReviews(key),
    queryFn: () =>
      api.get<AdminReviewsResponse<AdminReviewItem | AdminFeedbackItem>>(
        `/admin/reviews?${key}`
      ),
    enabled: Boolean(user && isAdmin && (params.enabled ?? true)),
    staleTime: 15_000,
  });
}

export function useModerateReview() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      userId: string;
      hiddenByAdmin: boolean;
      hiddenReason?: string | null;
    }) =>
      api.patch<{ userId: string; hiddenByAdmin: boolean; hiddenReason: string | null }>(
        `/admin/reviews/${encodeURIComponent(input.userId)}`,
        {
          hiddenByAdmin: input.hiddenByAdmin,
          hiddenReason: input.hiddenReason ?? null,
        }
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'reviews'] });
      void queryClient.invalidateQueries({ queryKey: ['reviews'] });
    },
  });
}

export function useSetFeedbackRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { orderId: string; read: boolean }) =>
      api.patch<{ orderId: string; read: boolean }>(
        `/admin/feedback/${encodeURIComponent(input.orderId)}`,
        { read: input.read }
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'reviews'] });
    },
  });
}
