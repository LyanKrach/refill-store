import { useState } from 'react';
import { CheckCircle2, Eye, EyeOff, MessageSquareLock, Star } from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { EmptyState, FullPageLoader } from '@/components/ui/Feedback';
import {
  useAdminReviews,
  useModerateReview,
  useSetFeedbackRead,
  type AdminFeedbackItem,
  type AdminReviewItem,
} from '@/hooks/useReviews';
import { formatDateTime } from '@/lib/format';
import { cn, errorMessage } from '@/lib/utils';

type TabKey = 'reviews' | 'suggestions';
type VisibilityKey = 'all' | 'public' | 'hidden';

export function AdminReviews() {
  const [tab, setTab] = useState<TabKey>('reviews');
  const [visibility, setVisibility] = useState<VisibilityKey>('all');
  const [ratingFilter, setRatingFilter] = useState<number | null>(null);
  const [onlyUnread, setOnlyUnread] = useState(false);

  const query = useAdminReviews({
    tab,
    visibility,
    rating: ratingFilter,
    onlyUnread,
    limit: 50,
  });
  const moderate = useModerateReview();
  const markRead = useSetFeedbackRead();

  const counts = query.data?.counts ?? {
    totalPublic: 0,
    totalHidden: 0,
    unreadSuggestions: 0,
  };

  const reviewItems =
    tab === 'reviews' ? ((query.data?.items ?? []) as AdminReviewItem[]) : [];
  const feedbackItems =
    tab === 'suggestions' ? ((query.data?.items ?? []) as AdminFeedbackItem[]) : [];

  const handleToggleHide = (item: AdminReviewItem) => {
    const nextHidden = !item.hiddenByAdmin;
    moderate.mutate(
      {
        userId: item.userId,
        hiddenByAdmin: nextHidden,
        hiddenReason: nextHidden ? 'Moderada por administración' : null,
      },
      {
        onSuccess: () => {
          toast.success(nextHidden ? 'Comentario ocultado del inicio.' : 'Reseña visible de nuevo.');
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  const handleToggleRead = (item: AdminFeedbackItem) => {
    const nextRead = !item.read;
    markRead.mutate(
      { orderId: item.orderId, read: nextRead },
      {
        onSuccess: () => {
          toast.success(nextRead ? 'Sugerencia marcada como leída.' : 'Marcada como no leída.');
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  return (
    <div className="space-y-5">
      <div>
        <h1 className="font-display text-2xl font-bold text-white">Reseñas y Sugerencias</h1>
        <p className="mt-1 text-sm text-slate-400">
          Modera reseñas públicas verificadas y revisa el buzón privado por orden.
        </p>
      </div>

      {/* Tabs principales */}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setTab('reviews')}
          className={cn(
            'inline-flex items-center gap-2 rounded-xl border px-4 py-2 text-sm font-semibold transition',
            tab === 'reviews'
              ? 'border-neon-red bg-neon-red/15 text-white'
              : 'border-base-600 bg-base-800 text-slate-400 hover:text-white'
          )}
        >
          <Star className="h-4 w-4" aria-hidden />
          Reseñas públicas
          <span className="rounded-full bg-base-700 px-2 py-0.5 text-[11px] tabular text-slate-200">
            {counts.totalPublic + counts.totalHidden}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setTab('suggestions')}
          className={cn(
            'inline-flex items-center gap-2 rounded-xl border px-4 py-2 text-sm font-semibold transition',
            tab === 'suggestions'
              ? 'border-neon-red bg-neon-red/15 text-white'
              : 'border-base-600 bg-base-800 text-slate-400 hover:text-white'
          )}
        >
          <MessageSquareLock className="h-4 w-4" aria-hidden />
          Sugerencias privadas
          {counts.unreadSuggestions > 0 && (
            <span className="rounded-full bg-neon-red px-2 py-0.5 text-[11px] font-bold tabular text-white">
              {counts.unreadSuggestions}
            </span>
          )}
        </button>
      </div>

      {/* Filtros */}
      {tab === 'reviews' ? (
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              { id: 'all', label: `Todas (${counts.totalPublic + counts.totalHidden})` },
              { id: 'public', label: `Visibles (${counts.totalPublic})` },
              { id: 'hidden', label: `Ocultas (${counts.totalHidden})` },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setVisibility(f.id)}
              className={cn(
                'rounded-lg border px-3 py-1.5 text-xs font-semibold transition',
                visibility === f.id
                  ? 'border-neon-red/60 bg-neon-red/15 text-red-100'
                  : 'border-base-600 bg-base-800 text-slate-400 hover:text-white'
              )}
            >
              {f.label}
            </button>
          ))}

          <select
            aria-label="Filtrar por estrellas"
            value={ratingFilter ?? ''}
            onChange={(e) => setRatingFilter(e.target.value ? Number(e.target.value) : null)}
            className="rounded-lg border border-base-600 bg-base-800 px-3 py-1.5 text-xs font-medium text-white focus:border-neon-red focus:outline-none"
          >
            <option value="">Todas las estrellas</option>
            {[5, 4, 3, 2, 1].map((s) => (
              <option key={s} value={s}>
                {s} estrella{s === 1 ? '' : 's'}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-300">
          <input
            type="checkbox"
            checked={onlyUnread}
            onChange={(e) => setOnlyUnread(e.target.checked)}
            className="h-4 w-4 rounded border-base-600 bg-base-800 accent-neon-red"
          />
          Mostrar solo no leídas
        </label>
      )}

      {query.isLoading ? (
        <FullPageLoader label="Cargando..." />
      ) : tab === 'reviews' ? (
        reviewItems.length === 0 ? (
          <EmptyState
            title="Sin reseñas en este filtro"
            description="No hay reseñas públicas registradas con los filtros seleccionados."
          />
        ) : (
          <div className="space-y-3">
            {reviewItems.map((item) => (
              <article
                key={item.userId}
                className={cn(
                  'card flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between',
                  item.hiddenByAdmin && 'border-red-500/30 bg-red-950/15'
                )}
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-words text-sm font-bold text-white">
                      {item.authorName}
                    </span>
                    <span className="inline-flex items-center gap-0.5 text-xs font-semibold text-amber-300">
                      {item.rating}
                      <Star className="h-3.5 w-3.5 fill-amber-400 text-amber-400" aria-hidden />
                    </span>
                    {item.hiddenByAdmin ? (
                      <span className="rounded-full border border-red-500/30 bg-red-500/15 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                        Oculta
                      </span>
                    ) : (
                      <span className="rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                        Visible
                      </span>
                    )}
                  </div>

                  {item.comment ? (
                    <p className="break-words text-sm text-slate-200">{item.comment}</p>
                  ) : (
                    <p className="text-xs italic text-slate-500">Sin comentario escrito.</p>
                  )}

                  <p className="break-words text-[11px] text-slate-400">
                    {item.gameName} · {item.productName} · Orden{' '}
                    <span className="font-mono text-slate-300">{item.lastOrderCode}</span> ·{' '}
                    {formatDateTime(item.updatedAt)}
                  </p>
                </div>

                <Button
                  size="sm"
                  variant={item.hiddenByAdmin ? 'secondary' : 'danger'}
                  loading={moderate.isPending}
                  leftIcon={
                    item.hiddenByAdmin ? (
                      <Eye className="h-4 w-4" aria-hidden />
                    ) : (
                      <EyeOff className="h-4 w-4" aria-hidden />
                    )
                  }
                  onClick={() => handleToggleHide(item)}
                >
                  {item.hiddenByAdmin ? 'Mostrar de nuevo' : 'Ocultar comentario'}
                </Button>
              </article>
            ))}
          </div>
        )
      ) : feedbackItems.length === 0 ? (
        <EmptyState
          title="Sin sugerencias privadas"
          description="Los mensajes privados enviados post-recarga aparecerán aquí."
        />
      ) : (
        <div className="space-y-3">
          {feedbackItems.map((item) => (
            <article
              key={item.orderId}
              className={cn(
                'card flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between',
                !item.read && 'border-amber-500/35 bg-amber-950/10'
              )}
            >
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-words text-sm font-bold text-white">
                    {item.authorName}
                  </span>
                  <span className="font-mono text-xs text-slate-300">{item.orderCode}</span>
                  {!item.read && (
                    <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-300">
                      Nueva
                    </span>
                  )}
                </div>

                <p className="break-words text-sm text-slate-200">{item.message}</p>

                <p className="break-words text-[11px] text-slate-400">
                  {item.gameName} · {item.productName} · {formatDateTime(item.createdAt)}
                </p>
              </div>

              <Button
                size="sm"
                variant={item.read ? 'ghost' : 'secondary'}
                loading={markRead.isPending}
                leftIcon={<CheckCircle2 className="h-4 w-4" aria-hidden />}
                onClick={() => handleToggleRead(item)}
              >
                {item.read ? 'Marcar no leída' : 'Marcar leída'}
              </Button>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
