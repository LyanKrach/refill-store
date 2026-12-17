import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ArrowLeft, Clock, Lock } from 'lucide-react';
import { useDocumentTitle } from '@/hooks/useMisc';
import { AnimatedBackground } from '@/components/common/Decor';
import { ROUTES } from '@/lib/constants';
import {
  TELEGRAM_PREMIUM_COMING_SOON,
  TELEGRAM_PREMIUM_META,
} from '@/config/aiPreview';

export function TelegramPremiumComingSoonPage() {
  useDocumentTitle(
    TELEGRAM_PREMIUM_COMING_SOON
      ? `${TELEGRAM_PREMIUM_META.label} · ${TELEGRAM_PREMIUM_META.badge}`
      : TELEGRAM_PREMIUM_META.label
  );

  return (
    <div className="relative min-h-[60vh]">
      <AnimatedBackground className="h-72" />

      <div className="relative mx-auto max-w-3xl px-4 pb-12 pt-5">
        <Link
          to={ROUTES.home}
          className="mb-5 inline-flex items-center gap-2 text-sm text-slate-400 transition-colors hover:text-white"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden /> Volver al inicio
        </Link>

        <motion.article
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.35 }}
          className="neon-card overflow-hidden border-base-600"
        >
          <div
            className="relative h-48 bg-cover bg-center sm:h-72"
            style={{ backgroundImage: `url(${TELEGRAM_PREMIUM_META.backgroundSrc})` }}
          >
            <div className="absolute inset-0 bg-gradient-to-t from-base-800 via-base-800/30 to-transparent" />

            <span
              data-surface="dark"
              className="absolute right-3 top-3 z-10 inline-flex items-center gap-1 rounded-full border border-neon-red/40 bg-black/70 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white backdrop-blur"
            >
              <Lock className="h-3 w-3 text-neon-crimson" aria-hidden />
              {TELEGRAM_PREMIUM_META.badge}
            </span>

            <span className="absolute bottom-3 left-4 z-10 flex h-14 w-14 items-center justify-center rounded-2xl border border-white/20 bg-black/60 p-2 backdrop-blur sm:h-16 sm:w-16">
              <img
                src={TELEGRAM_PREMIUM_META.logoSrc}
                alt=""
                aria-hidden="true"
                className="h-full w-full object-contain"
              />
            </span>
          </div>

          <div className="p-5 sm:p-6">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1
                className="card-title text-2xl font-black sm:text-3xl"
                style={{ color: 'var(--card-title, #ffffff)' }}
              >
                {TELEGRAM_PREMIUM_META.label}
              </h1>
              {TELEGRAM_PREMIUM_COMING_SOON && (
                <span className="inline-flex items-center rounded-full border border-neon-red/40 bg-neon-red/15 px-3 py-1 text-xs font-bold uppercase tracking-wider text-neon-crimson">
                  {TELEGRAM_PREMIUM_META.badge}
                </span>
              )}
            </div>
            <p className="mt-1 text-sm text-slate-400">{TELEGRAM_PREMIUM_META.tagline}</p>

            <div className="mt-5 flex items-start gap-3 rounded-xl border border-neon-red/30 bg-neon-red/5 p-4">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-neon-red/15 text-neon-crimson">
                <Clock className="h-4 w-4" aria-hidden />
              </span>
              <p className="text-sm leading-relaxed text-slate-300">
                {TELEGRAM_PREMIUM_META.notice}
              </p>
            </div>
          </div>
        </motion.article>

        <div className="mt-8 flex justify-center">
          <Link
            to={ROUTES.home}
            className="inline-flex items-center gap-2 rounded-xl bg-neon-red px-5 py-3 text-sm font-bold text-white shadow-glow transition hover:bg-neon-crimson"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            Volver al inicio / catálogo
          </Link>
        </div>
      </div>
    </div>
  );
}
