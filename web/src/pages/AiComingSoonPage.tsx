import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ArrowLeft, Clock, Sparkles } from 'lucide-react';
import { useDocumentTitle } from '@/hooks/useMisc';
import { AnimatedBackground } from '@/components/common/Decor';
import { ROUTES } from '@/lib/constants';
import { hexToRgb } from '@/lib/utils';
import {
  AI_PREVIEW_PRODUCTS,
  AI_SECTION_COMING_SOON,
  AI_SECTION_META,
} from '@/config/aiPreview';

export function AiComingSoonPage() {
  useDocumentTitle(
    AI_SECTION_COMING_SOON
      ? `${AI_SECTION_META.label} · ${AI_SECTION_META.badge}`
      : AI_SECTION_META.label
  );

  return (
    <div className="relative min-h-[60vh]">
      <AnimatedBackground className="h-72" />

      <div className="relative mx-auto max-w-6xl px-4 pb-12 pt-5">
        <Link
          to={ROUTES.home}
          className="mb-5 inline-flex items-center gap-2 text-sm text-slate-400 transition-colors hover:text-white"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden /> Volver al inicio
        </Link>

        <header className="mb-6">
          <div className="mb-4 flex items-center gap-3.5">
            <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-neon-red/15 text-neon-crimson">
              <Sparkles className="h-6 w-6" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-2xl font-black text-white sm:text-3xl">
                  {AI_SECTION_META.label}
                </h1>
                {AI_SECTION_COMING_SOON && (
                  <span className="inline-flex items-center rounded-full border border-neon-red/40 bg-neon-red/15 px-3 py-1 text-xs font-bold uppercase tracking-wider text-neon-crimson">
                    {AI_SECTION_META.badge}
                  </span>
                )}
              </div>
              <p className="mt-1 text-sm text-slate-400">{AI_SECTION_META.subtitle}</p>
            </div>
          </div>

          <div className="overflow-hidden rounded-2xl border border-base-600 bg-base-800 shadow-glow">
            <img
              src={AI_SECTION_META.bannerSrc}
              alt="IA — Próximamente en Refill Store: ChatGPT, Gemini, Claude, Telegram Premium y más"
              className="block h-auto w-full"
            />
          </div>
        </header>

        {AI_SECTION_COMING_SOON && (
          <div className="neon-card mb-8 flex items-start gap-3 border-neon-red/30 p-4 sm:p-5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-neon-red/15 text-neon-crimson">
              <Clock className="h-4 w-4" aria-hidden />
            </span>
            <p className="text-sm leading-relaxed text-slate-300">
              {AI_SECTION_META.notice}
            </p>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
          {AI_PREVIEW_PRODUCTS.map((product, index) => {
            const accentRgb = hexToRgb(product.accent);

            return (
              <motion.article
                key={product.id}
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: index * 0.06, duration: 0.35 }}
                className="group relative overflow-hidden rounded-2xl border border-base-600 bg-base-800 transition-all duration-200 hover:-translate-y-0.5 hover:border-white/20"
                style={{
                  boxShadow: `0 10px 40px -20px rgba(${accentRgb}, 0.6)`,
                }}
              >
                <div
                  className="relative h-32 sm:h-40"
                  style={{
                    background: `url(${product.backgroundSrc}) center/cover`,
                  }}
                >
                  <div className="absolute inset-0 bg-gradient-to-t from-base-800 via-base-800/40 to-transparent" />

                  {AI_SECTION_COMING_SOON && (
                    <span
                      data-surface="dark"
                      className="absolute right-2.5 top-2.5 z-10 inline-flex items-center gap-1 rounded-full border border-neon-red/40 bg-black/70 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white backdrop-blur"
                    >
                      <Sparkles className="h-3 w-3 text-neon-crimson" aria-hidden />
                      {AI_SECTION_META.badge}
                    </span>
                  )}
                </div>

                <div className="flex items-center justify-between gap-3 p-4">
                  <div className="min-w-0 flex-1">
                    <h2
                      className="card-title line-clamp-2 text-base font-bold leading-snug text-white"
                      style={{ color: 'var(--card-title, #ffffff)' }}
                    >
                      {product.name}
                    </h2>
                    <p className="mt-1 truncate text-sm text-slate-400">
                      {product.tagline}
                    </p>
                  </div>

                  {AI_SECTION_COMING_SOON && (
                    <span className="shrink-0 rounded-full border border-neon-red/30 bg-neon-red/10 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-neon-crimson">
                      {AI_SECTION_META.badge}
                    </span>
                  )}
                </div>
              </motion.article>
            );
          })}
        </div>

        <div className="mt-10 flex justify-center">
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
