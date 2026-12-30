import { BadgeCheck, Star } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { usePublicReviews } from '@/hooks/useReviews';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';

const STAR_ROWS = [5, 4, 3, 2, 1] as const;

function StarsRow({ value, size = 'sm' }: { value: number; size?: 'sm' | 'md' }) {
  const cls = size === 'md' ? 'h-4 w-4' : 'h-3.5 w-3.5';
  return (
    <span className="inline-flex items-center gap-0.5" aria-label={`${value} de 5 estrellas`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Star
          key={n}
          className={cn(cls, n <= Math.round(value) ? 'fill-amber-400 text-amber-400' : 'text-base-500')}
          aria-hidden
        />
      ))}
    </span>
  );
}

/**
 * Sección global de reseñas verificadas estilo Play Store para `HomePage`.
 * No se renderiza si `totalReviews === 0`.
 */
export function GlobalReviewsSection() {
  const { stats, items, isLoading, hasMore, loadMore, isLoadingMore } = usePublicReviews(6);

  if (isLoading || !stats || stats.totalReviews === 0) {
    return null;
  }

  return (
    <section className="mx-auto max-w-6xl px-4" aria-labelledby="global-reviews-title">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h2 id="global-reviews-title" className="font-display text-xl font-bold text-white sm:text-2xl">
            Opiniones verificadas
          </h2>
          <p className="mt-0.5 break-words text-xs text-slate-400 sm:text-sm">
            Reseñas reales de clientes con compras completadas en Refill Store.
          </p>
        </div>
      </div>

      {/* Resumen estilo Play Store */}
      <div className="card mb-4 grid gap-6 p-5 sm:grid-cols-[200px_1fr] sm:items-center">
        <div className="flex flex-col items-center justify-center text-center sm:border-r sm:border-base-600 sm:pr-6">
          <p className="font-display text-5xl font-black leading-none text-white tabular">
            {stats.averageRating.toFixed(1)}
          </p>
          <div className="mt-2">
            <StarsRow value={stats.averageRating} size="md" />
          </div>
          <p className="mt-1.5 text-xs text-slate-400">
            {stats.totalReviews} {stats.totalReviews === 1 ? 'cliente verificado' : 'clientes verificados'}
          </p>
        </div>

        <div className="space-y-2">
          {STAR_ROWS.map((stars) => {
            const count = stats.distribution[stars] ?? 0;
            const pct = stats.totalReviews > 0 ? Math.round((count / stats.totalReviews) * 100) : 0;
            return (
              <div key={stars} className="flex items-center gap-3 text-xs">
                <span className="flex w-8 shrink-0 items-center justify-end gap-1 font-semibold text-slate-300 tabular">
                  {stars}
                  <Star className="h-3 w-3 fill-amber-400 text-amber-400" aria-hidden />
                </span>
                <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-base-700">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-amber-500 to-amber-300 transition-all duration-300"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className="w-9 shrink-0 text-right text-slate-400 tabular">{count}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Tarjetas de reseñas */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((review) => (
          <article key={review.id} className="card flex min-w-0 flex-col gap-3 p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="break-words text-sm font-semibold text-white">
                  {review.authorName}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <StarsRow value={review.rating} />
                  <span className="text-[11px] text-slate-500">
                    {formatDateTime(review.updatedAt)}
                  </span>
                </div>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                <BadgeCheck className="h-3 w-3" aria-hidden />
                Compra verificada
              </span>
            </div>

            {review.comment && (
              <p className="break-words text-sm leading-relaxed text-slate-200">
                {review.comment}
              </p>
            )}

            <p className="mt-auto break-words border-t border-base-700 pt-2 text-[11px] text-slate-400">
              {review.gameName} · {review.productName}
            </p>
          </article>
        ))}
      </div>

      {hasMore && (
        <div className="mt-4 flex justify-center">
          <Button variant="secondary" loading={isLoadingMore} onClick={loadMore}>
            Ver más reseñas
          </Button>
        </div>
      )}
    </section>
  );
}
