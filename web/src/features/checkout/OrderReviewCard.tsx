import { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronUp, MessageSquareLock, Star } from 'lucide-react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { Textarea } from '@/components/ui/Field';
import { useOrderReviewState, useSubmitOrderReview } from '@/hooks/useReviews';
import { cn, errorMessage } from '@/lib/utils';

const RATING_LABELS: Record<number, string> = {
  1: 'Necesita mejorar',
  2: 'Regular',
  3: 'Buena',
  4: 'Muy buena',
  5: '¡Excelente!',
};

interface OrderReviewCardProps {
  orderId: string;
  enabled: boolean;
}

/**
 * Tarjeta post-recarga (solo para órdenes `completed`).
 *
 * - Primera vez (`myReview === null`): invita a calificar 1–5 ★ con comentario
 *   público opcional y desplegable opcional para sugerencia privada al equipo.
 * - Si ya tiene reseña (`myReview !== null`): NO repite el prompt de estrellas;
 *   muestra una línea discreta con enlace *Editar* y deja visible el buzón
 *   privado para esta recarga específica.
 */
export function OrderReviewCard({ orderId, enabled }: OrderReviewCardProps) {
  const stateQuery = useOrderReviewState(orderId, enabled);
  const submit = useSubmitOrderReview(orderId);

  const [editingReview, setEditingReview] = useState(false);
  const [rating, setRating] = useState(0);
  const [hoverRating, setHoverRating] = useState(0);
  const [comment, setComment] = useState('');
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [privateFeedback, setPrivateFeedback] = useState('');
  const [editingFeedback, setEditingFeedback] = useState(false);

  const myReview = stateQuery.data?.myReview ?? null;
  const existingFeedback = stateQuery.data?.orderFeedback ?? null;

  useEffect(() => {
    if (myReview) {
      setRating(myReview.rating);
      setComment(myReview.comment ?? '');
    }
  }, [myReview?.rating, myReview?.comment]);

  useEffect(() => {
    if (existingFeedback) {
      setPrivateFeedback(existingFeedback.message);
    }
  }, [existingFeedback?.message]);

  if (!enabled || stateQuery.isLoading || stateQuery.isError || !stateQuery.data) {
    return null;
  }

  const showPublicEditor = !myReview || editingReview;
  const displayStars = hoverRating || rating;

  const handleSavePublicAndOptionalFeedback = () => {
    if (rating < 1 || rating > 5) {
      toast.error('Selecciona de 1 a 5 estrellas para publicar tu reseña.');
      return;
    }
    const cleanComment = comment.trim();
    const cleanFeedback = privateFeedback.trim();
    submit.mutate(
      {
        rating,
        comment: cleanComment,
        ...(cleanFeedback && (!existingFeedback || editingFeedback || !myReview)
          ? { privateFeedback: cleanFeedback }
          : {}),
      },
      {
        onSuccess: () => {
          toast.success(
            myReview ? 'Tu reseña fue actualizada.' : '¡Gracias por calificar Refill Store!'
          );
          setEditingReview(false);
          if (cleanFeedback) {
            setEditingFeedback(false);
            setFeedbackOpen(false);
          }
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  const handleSavePrivateOnly = () => {
    const cleanFeedback = privateFeedback.trim();
    if (!cleanFeedback) {
      toast.error('Escribe tu sugerencia antes de enviarla.');
      return;
    }
    submit.mutate(
      { privateFeedback: cleanFeedback },
      {
        onSuccess: () => {
          toast.success('Sugerencia privada enviada al equipo.');
          setEditingFeedback(false);
          setFeedbackOpen(false);
        },
        onError: (err) => toast.error(errorMessage(err)),
      }
    );
  };

  return (
    <div className="card space-y-4 text-left">
      {/* Reseña pública única */}
      {showPublicEditor ? (
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="break-words text-sm font-semibold text-white">
                {myReview ? 'Editar tu reseña pública' : '¿Qué tal fue tu experiencia?'}
              </p>
              <p className="mt-0.5 break-words text-xs text-slate-400">
                {myReview
                  ? 'Solo tienes 1 reseña pública en la tienda; actualizarla reemplazará la anterior.'
                  : 'Tu calificación ayuda a otros compradores (1 reseña pública por cuenta).'}
              </p>
            </div>
            {myReview && (
              <button
                type="button"
                onClick={() => {
                  setRating(myReview.rating);
                  setComment(myReview.comment ?? '');
                  setEditingReview(false);
                }}
                className="shrink-0 text-xs font-medium text-slate-400 hover:text-white"
              >
                Cancelar
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Calificación en estrellas">
            {[1, 2, 3, 4, 5].map((value) => {
              const active = value <= displayStars;
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={rating === value}
                  aria-label={`${value} estrella${value === 1 ? '' : 's'}`}
                  onMouseEnter={() => setHoverRating(value)}
                  onMouseLeave={() => setHoverRating(0)}
                  onClick={() => setRating(value)}
                  className="rounded-lg p-1.5 transition hover:scale-110 focus:outline-none focus:ring-2 focus:ring-neon-red/50"
                >
                  <Star
                    className={cn(
                      'h-7 w-7 transition-colors',
                      active ? 'fill-amber-400 text-amber-400' : 'text-base-500 hover:text-amber-300/70'
                    )}
                    aria-hidden
                  />
                </button>
              );
            })}
            {displayStars > 0 && (
              <span className="ml-1 text-xs font-semibold text-amber-300">
                {RATING_LABELS[displayStars]}
              </span>
            )}
          </div>

          <Textarea
            placeholder="Cuéntanos tu experiencia... (opcional)"
            rows={2}
            maxLength={400}
            value={comment}
            onChange={(event) => setComment(event.target.value.slice(0, 400))}
            hint={`${comment.length}/400`}
          />

          {/* Desplegable opcional de sugerencia privada cuando aún no ha calificado */}
          {!myReview && (
            <div className="rounded-xl border border-base-600 bg-base-900/50">
              <button
                type="button"
                onClick={() => setFeedbackOpen((open) => !open)}
                className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-slate-300 hover:text-white"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <MessageSquareLock className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden />
                  <span className="break-words">Enviar sugerencia privada al equipo</span>
                </span>
                {feedbackOpen ? (
                  <ChevronUp className="h-4 w-4 shrink-0 text-slate-400" aria-hidden />
                ) : (
                  <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" aria-hidden />
                )}
              </button>
              {feedbackOpen && (
                <div className="space-y-2 border-t border-base-600 p-3">
                  <Textarea
                    placeholder="Solo el equipo verá este mensaje (no se publica)."
                    rows={2}
                    maxLength={800}
                    value={privateFeedback}
                    onChange={(event) => setPrivateFeedback(event.target.value.slice(0, 800))}
                    hint={`${privateFeedback.length}/800`}
                  />
                  {rating < 1 && privateFeedback.trim().length > 0 && (
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={submit.isPending}
                      onClick={handleSavePrivateOnly}
                    >
                      Enviar solo sugerencia privada
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}

          <Button
            fullWidth
            size="md"
            loading={submit.isPending}
            disabled={rating < 1}
            onClick={handleSavePublicAndOptionalFeedback}
          >
            {myReview ? 'Guardar cambios' : 'Publicar reseña'}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-base-600 bg-base-900/50 px-3 py-2.5 text-xs">
          <p className="flex min-w-0 flex-wrap items-center gap-1.5 text-slate-300">
            <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden />
            <span className="break-words">
              Ya calificaste la tienda:{' '}
              <strong className="text-amber-300">{myReview.rating} ★</strong>
            </span>
          </p>
          <button
            type="button"
            onClick={() => setEditingReview(true)}
            className="shrink-0 font-semibold text-neon-crimson underline underline-offset-2 hover:text-white"
          >
            Editar
          </button>
        </div>
      )}

      {/* Si ya tiene reseña pública, deja directo el buzón privado para esta recarga */}
      {myReview && (
        <div className="border-t border-base-600/80 pt-3">
          {existingFeedback && !editingFeedback ? (
            <div className="flex flex-wrap items-start justify-between gap-2 text-xs">
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-1.5 font-medium text-emerald-300">
                  <MessageSquareLock className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  Sugerencia privada enviada
                </p>
                <p className="mt-1 break-words text-slate-400">{existingFeedback.message}</p>
              </div>
              <button
                type="button"
                onClick={() => setEditingFeedback(true)}
                className="shrink-0 font-semibold text-slate-400 hover:text-white"
              >
                Editar
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <label className="flex items-center gap-1.5 text-xs font-semibold text-white">
                <MessageSquareLock className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden />
                Sugerencia privada para el equipo (opcional)
              </label>
              <Textarea
                placeholder="¿Algo que podamos mejorar en esta recarga? Solo el equipo verá esto."
                rows={2}
                maxLength={800}
                value={privateFeedback}
                onChange={(event) => setPrivateFeedback(event.target.value.slice(0, 800))}
                hint={`${privateFeedback.length}/800`}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={submit.isPending}
                  disabled={!privateFeedback.trim()}
                  onClick={handleSavePrivateOnly}
                >
                  Enviar sugerencia privada
                </Button>
                {editingFeedback && (
                  <button
                    type="button"
                    onClick={() => {
                      setPrivateFeedback(existingFeedback?.message ?? '');
                      setEditingFeedback(false);
                    }}
                    className="text-xs text-slate-400 hover:text-white"
                  >
                    Cancelar
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
