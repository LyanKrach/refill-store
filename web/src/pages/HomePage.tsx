import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import {
  ArrowRight,
  Bot,
  ChevronRight,
  Clock,
  Cpu,
  Film,
  Send,
  ShieldCheck,
  Sparkles,
  Wallet2,
  Gift,
  Globe,
  KeyRound,
  MapPin,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useCatalog } from '@/hooks/useCatalog';
import { useConfig } from '@/providers/ConfigProvider';
import { useAuth } from '@/providers/AuthProvider';
import { useTheme } from '@/context/ThemeContext';
import { useDocumentTitle } from '@/hooks/useMisc';
import { ActivityTicker } from '@/components/common/ActivityTicker';
import { CurrencyIcon } from '@/components/common/CurrencyIcon';
import { AnimatedBackground, CountUp } from '@/components/common/Decor';
import { HeroArt, HeroArtLight } from '@/components/common/Brand';
import { Skeleton, ErrorState, EmptyState, OrderStatusBadge } from '@/components/ui/Feedback';
import { ROUTES } from '@/lib/constants';
import { formatBs, formatRelative } from '@/lib/format';
import { shortOrderItem } from '@/lib/orderItem';
import { hexToRgb } from '@/lib/utils';
import { resolveRegionInfo, cleanGameTitle, compareCatalogGames } from '@/lib/regions';
import {
  AI_PREVIEW_PRODUCTS,
  AI_SECTION_COMING_SOON,
  AI_SECTION_META,
  type AiPreviewIconKey,
} from '@/config/aiPreview';
import type { Game } from '@/types/models';

const AI_PREVIEW_ICONS: Record<AiPreviewIconKey, LucideIcon> = {
  bot: Bot,
  sparkles: Sparkles,
  cpu: Cpu,
  film: Film,
  send: Send,
};

/** Tarjeta grande de juego, con la portada o un degradado del color propio. */
export function GameTile({
  game,
  packageCount,
  minPriceBs,
  index,
}: {
  game: Game;
  packageCount: number;
  minPriceBs?: number;
  index: number;
}) {
  const accent = game.accentColor || '#F03030';
  const accentSecondary = game.accentColorSecondary || '#3018F0';
  const regionInfo = resolveRegionInfo(game.regionCode || game.region, game.name, game.shortName);
  const deliveryLabel = game.providerFamily === 'gift_card'
    ? 'Código digital'
    : game.providerFamily === 'game_key'
      ? 'Game key'
      : 'Al instante';

  return (
    <motion.div
      initial={{ opacity: 0, y: 24 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-60px' }}
      transition={{ delay: index * 0.08, duration: 0.4 }}
    >
      <Link
        to={ROUTES.game(game.id)}
        className="neon-card sheen group block"
        data-selected="false"
        style={
          {
            '--accent': accent,
            '--accent-soft': `rgba(${hexToRgb(accent)}, 0.3)`,
          } as React.CSSProperties
        }
      >
        <div
          className="relative h-36 overflow-hidden sm:h-44"
          style={{
            background: (game.coverUrl || game.logoUrl)
              ? `url(${game.coverUrl || game.logoUrl}) center/cover`
              : `linear-gradient(135deg, ${accent} 0%, ${accentSecondary} 120%)`,
          }}
        >
          {/* Barrido de luz sutil, como el escaneo de una HUD. */}
          <span
            className="absolute inset-x-0 top-0 h-16 animate-scan-line bg-gradient-to-b from-white/25 to-transparent"
            aria-hidden
          />
          <div className="absolute inset-0 bg-gradient-to-t from-base-800 via-base-800/30 to-transparent" />

          {/* Badge de Región (Esquina superior izquierda) */}
          <span
            data-surface="dark"
            className={`absolute left-2.5 top-2.5 z-10 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold shadow-md backdrop-blur-sm border ${
              regionInfo.isRegionRestricted
                ? 'bg-amber-950/95 text-amber-300 border-amber-500/50'
                : 'bg-emerald-950/90 text-emerald-300 border-emerald-500/40'
            }`}
          >
            {regionInfo.isRegionRestricted ? (
              <MapPin className="h-2.5 w-2.5 shrink-0 text-amber-400" aria-hidden />
            ) : (
              <Globe className="h-2.5 w-2.5 shrink-0 text-emerald-400" aria-hidden />
            )}
            <span>{regionInfo.regionBadge}</span>
          </span>

          {!game.coverUrl && !game.logoUrl && (
            <span
              className="absolute inset-0 flex items-center justify-center text-6xl opacity-90 drop-shadow-2xl transition-transform duration-500 group-hover:scale-110"
              aria-hidden
            >
              <CurrencyIcon game={game} className="h-16 w-16 text-6xl" />
            </span>
          )}

          <span
            data-surface="dark"
            className="absolute right-2.5 top-2.5 z-10 inline-flex items-center gap-1 rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white backdrop-blur border border-white/10"
          >
            {game.providerFamily === 'gift_card' ? (
              <Gift className="h-3 w-3 text-emerald-300" aria-hidden />
            ) : game.providerFamily === 'game_key' ? (
              <KeyRound className="h-3 w-3 text-sky-300" aria-hidden />
            ) : (
              <Zap className="h-3 w-3 text-emerald-400" aria-hidden />
            )}
            {deliveryLabel}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2.5 p-3.5 sm:p-4">
          <div className="min-w-0 flex-1">
            <h3
              className="card-title line-clamp-2 min-h-[2.5rem] text-sm sm:text-base font-bold leading-snug text-white"
              style={{ color: 'var(--card-title, #ffffff)' }}
              title={cleanGameTitle(game.name)}
            >
              {cleanGameTitle(game.name)}
            </h3>
            <p className="mt-1 truncate text-xs text-slate-400">
              {packageCount} paquetes
              {minPriceBs !== undefined && (
                <>
                  <span className="text-slate-700"> · </span>
                  desde <span className="tabular font-semibold text-slate-300">{formatBs(minPriceBs)}</span>
                </>
              )}
            </p>
          </div>

          <span
            className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl transition-transform duration-200 group-hover:translate-x-1"
            style={{ backgroundColor: `rgba(${hexToRgb(accent)}, 0.18)`, color: accent }}
          >
            <ChevronRight className="h-5 w-5" aria-hidden />
          </span>
        </div>
      </Link>
    </motion.div>
  );
}

function Hero() {
  const { config } = useConfig();
  const { isLight } = useTheme();

  return (
    <section className="relative">
      <div className="hero-banner-wrapper">
        <div
          className="hero-banner-stage relative overflow-hidden"
          data-surface={isLight ? undefined : 'dark'}
        >
          {/* El arte de marca va detrás; en modo claro usa marca de agua vectorial limpia. */}
          {isLight ? (
            <HeroArtLight className="h-full" />
          ) : (
            <>
              <HeroArt className="h-full" />
              <AnimatedBackground className="h-full opacity-40" />
            </>
          )}

          <div className="hero-banner-inner relative mx-auto max-w-6xl px-4 pb-10 pt-10 sm:pb-12 sm:pt-16">
            <motion.div
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.45 }}
              className="max-w-2xl"
            >
              <span className="hero-status-pill inline-flex items-center gap-2 rounded-full border border-neon-red/30 bg-neon-red/10 px-3 py-1 text-xs font-bold uppercase tracking-wider text-neon-crimson">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-400" />
                </span>
                Entrega automática 24/7
              </span>

              <h1 className="mt-4 text-4xl font-black leading-[1.05] tracking-tight sm:text-6xl">
                Recarga tus juegos
                <br />
                <span className="gradient-text text-glow">en segundos</span>
              </h1>

              <p className="mt-4 max-w-lg text-base text-slate-400 sm:text-lg">
                {config?.tagline ??
                  'Recargas de juegos y gift cards para Latinoamérica, con pago verificado y entrega digital.'}
              </p>

              <div className="mt-7 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  data-keep-white="true"
                  onClick={() => {
                    document.getElementById('juegos')?.scrollIntoView({ behavior: 'smooth' });
                  }}
                  className="group inline-flex h-14 items-center gap-2.5 rounded-2xl bg-brand-gradient px-7 text-base font-black text-white shadow-glow transition active:scale-[0.98]"
                >
                  Ver catálogo
                  <ArrowRight
                    className="h-5 w-5 transition-transform group-hover:translate-x-1"
                    aria-hidden
                  />
                </button>

                {config && (
                  <div className="hero-rate-card inline-flex h-14 items-center gap-2.5 rounded-2xl border border-base-600 bg-base-800/70 px-5 backdrop-blur">
                    <Wallet2 className="h-5 w-5 text-emerald-400" aria-hidden />
                    <div className="leading-tight">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                        Tasa del día
                      </p>
                      <p className="text-sm font-bold tabular text-white">
                        <CountUp value={config.rate} format={(value) => formatBs(value)} />
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </motion.div>
          </div>
        </div>
      </div>

      <div className="relative mx-auto max-w-6xl px-4 pb-10 pt-6 sm:pt-8">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {[
            {
              icon: Clock,
              title: 'Menos de 5 minutos',
              text: 'Pagas, pegas la referencia y la recarga sale sola.',
              href: `${ROUTES.faq}#tiempo-entrega`,
            },
            {
              icon: ShieldCheck,
              title: 'Pago verificado',
              text: 'Validamos tu Pago Móvil BDV contra el banco antes de despachar.',
              href: ROUTES.faq,
            },
            {
              icon: Sparkles,
              title: 'Sube de nivel',
              text: 'Mientras más compras, mejor nivel y más descuento en cada recarga.',
              href: `${ROUTES.faq}#descuento-nivel`,
            },
          ].map((item, index) => (
            <motion.div
              key={item.title}
              initial={{ opacity: 0, y: 20 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ delay: index * 0.1, duration: 0.35 }}
            >
              <Link
                to={item.href}
                className="neon-card group flex h-full items-start gap-3 p-4 transition-all hover:-translate-y-1 hover:shadow-lg hover:shadow-neon-red/10"
              >
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-neon-red/15 text-neon-red transition-colors group-hover:bg-neon-red/25">
                  <item.icon className="h-5 w-5" aria-hidden />
                </span>
                <div>
                  <p className="text-sm font-bold text-white transition-colors group-hover:text-neon-crimson">{item.title}</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-slate-400">{item.text}</p>
                </div>
              </Link>
            </motion.div>
          ))}
        </div>
      </div>
    </section>
  );
}

function ActiveOrdersStrip() {
  const { me } = useAuth();

  const active = (me?.recentOrders ?? []).filter((order) =>
    ['awaiting_payment', 'verifying', 'paid', 'dispatching', 'awaiting_manual', 'in_review', 'failed'].includes(
      order.status
    )
  );

  if (active.length === 0) return null;

  return (
    <section className="mx-auto max-w-6xl px-4">
      <div className="neon-card border-neon-red/40 p-4" data-selected="true">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-sm font-bold text-white">Tienes órdenes en curso</h2>
          <Link to={ROUTES.orders} className="text-xs font-bold text-neon-crimson hover:underline">
            Ver todas
          </Link>
        </div>

        <ul className="space-y-2">
          {active.slice(0, 3).map((order) => (
            <li key={order.id}>
              <Link
                to={ROUTES.order(order.id)}
                className="flex items-center justify-between gap-3 rounded-xl bg-base-900/60 px-3 py-2.5 transition hover:bg-base-700/60"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-white">{shortOrderItem(order)}</p>
                  <p className="text-xs text-slate-500">
                    {order.code} · {formatRelative(order.createdAt)}
                  </p>
                </div>
                <OrderStatusBadge status={order.status} />
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/** Muestra marcas variadas en la portada evitando clones repetidos de la misma franquicia */
function getHomeDisplayGames(games: Game[], limit: number): Game[] {
  const seenBrands = new Set<string>();
  const diverse: Game[] = [];
  const remaining: Game[] = [];

  for (const game of games) {
    const baseName = cleanGameTitle(game.name).toLowerCase();
    const brandKey = baseName.includes('roblox')
      ? 'roblox'
      : baseName.includes('steam')
        ? 'steam'
        : baseName.includes('google play')
          ? 'google-play'
          : baseName.includes('playstation') || baseName.includes('psn')
            ? 'playstation'
            : baseName.includes('xbox')
              ? 'xbox'
              : baseName.includes('nintendo')
                ? 'nintendo'
                : baseName.includes('apple') || baseName.includes('itunes')
                  ? 'apple'
                  : baseName.includes('razer')
                    ? 'razer'
                    : baseName;

    if (!seenBrands.has(brandKey)) {
      seenBrands.add(brandKey);
      diverse.push(game);
    } else {
      remaining.push(game);
    }
  }

  return [...diverse, ...remaining].slice(0, limit);
}

export function HomePage() {
  useDocumentTitle('');
  const { data, isLoading, error, refetch } = useCatalog();

  const games = data?.games ?? [];
  const grouped = useMemo(() => {
    const groups = new Map<'topup' | 'gift_card' | 'game_key', Game[]>();
    for (const game of games) {
      const key = game.providerFamily ?? 'topup';
      const items = groups.get(key) ?? [];
      items.push(game);
      groups.set(key, items);
    }
    for (const list of groups.values()) {
      list.sort(compareCatalogGames);
    }
    return groups;
  }, [games]);
  const familySections = [
    { id: 'topup' as const, label: 'Recargas de juegos', titleIcon: Zap },
    { id: 'gift_card' as const, label: 'Gift cards', titleIcon: Gift },
    { id: 'game_key' as const, label: 'Game keys', titleIcon: KeyRound },
  ].filter((family) => (data?.familyCounts?.[family.id] ?? grouped.get(family.id)?.length ?? 0) > 0);

  return (
    <div className="w-full max-w-full space-y-10 overflow-x-hidden">
      <ActivityTicker />
      <Hero />
      <ActiveOrdersStrip />

      <span id="catalogo" className="sr-only" aria-hidden />
        <div id="juegos" data-tour="catalog-selector" className="mx-1 scroll-mt-20 space-y-10 rounded-3xl transition-all duration-500">
        {isLoading ? (
          // Sin esqueleto de game keys: con Central One esa sección casi nunca existe.
          (['topup', 'gift_card'] as const).map((family) => (
            <section key={family} className="mx-auto max-w-6xl px-4">
              <Skeleton className="mb-4 h-8 w-56 rounded-xl" />
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4">
                {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-56 rounded-2xl" />)}
              </div>
            </section>
          ))
        ) : error ? (
          <section className="mx-auto max-w-6xl px-4">
            <ErrorState message="No pudimos cargar el catálogo." action={
              <button type="button" onClick={() => void refetch()} className="rounded-xl bg-base-700 px-4 py-2 text-sm font-semibold text-white hover:bg-base-600">Reintentar</button>
            } />
          </section>
        ) : familySections.length === 0 ? (
          <section className="mx-auto max-w-6xl px-4"><EmptyState title="Catálogo en preparación" description="Todavía no hay productos publicados." /></section>
        ) : (
          familySections.map((family) => (
            <section key={family.id} className="mx-auto max-w-6xl px-4">
              <div className="mb-4 flex items-end justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-neon-red/15 text-neon-crimson">
                    <family.titleIcon className="h-5 w-5" aria-hidden />
                  </span>
                  <div>
                    <h2 className="text-xl font-black text-white sm:text-2xl">{family.label}</h2>
                    <p className="text-xs text-slate-400">{family.id === 'topup' ? 'Diamantes, monedas y pases directo a tu cuenta.' : family.id === 'gift_card' ? 'Códigos digitales para tus tiendas y servicios.' : 'Claves digitales de juegos para distintas plataformas.'}</p>
                  </div>
                </div>
                <Link to={ROUTES.family(family.id)} className="inline-flex shrink-0 items-center gap-1 text-xs font-bold text-neon-crimson hover:underline sm:text-sm">
                  Ver {data?.familyCounts?.[family.id] ?? grouped.get(family.id)?.length ?? 0}<ChevronRight className="h-4 w-4" aria-hidden />
                </Link>
              </div>
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4">
                {getHomeDisplayGames(grouped.get(family.id) ?? [], 8).map((game, index) => (
                  <GameTile key={game.id} game={game} index={index}
                    packageCount={game.productCount ?? 0}
                    minPriceBs={game.minPriceUsd != null && data ? game.minPriceUsd * data.rate : undefined} />
                ))}
              </div>
            </section>
          ))
        )}

        <section className="mx-auto max-w-6xl px-4">
          <div className="mb-4 flex items-end justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-neon-red/15 text-neon-crimson">
                <Sparkles className="h-5 w-5" aria-hidden />
              </span>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-xl font-black text-white sm:text-2xl">
                    {AI_SECTION_META.label}
                  </h2>
                  {AI_SECTION_COMING_SOON && (
                    <span className="rounded-full border border-neon-red/40 bg-neon-red/15 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-neon-crimson">
                      {AI_SECTION_META.badge}
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-400">{AI_SECTION_META.subtitle}</p>
              </div>
            </div>
            <Link
              to={ROUTES.ai}
              className="inline-flex shrink-0 items-center gap-1 text-xs font-bold text-neon-crimson hover:underline sm:text-sm"
            >
              Ver adelanto<ChevronRight className="h-4 w-4" aria-hidden />
            </Link>
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-4 lg:grid-cols-5">
            {AI_PREVIEW_PRODUCTS.map((product, index) => {
              const Icon = AI_PREVIEW_ICONS[product.icon];
              const accentRgb = hexToRgb(product.accent);

              return (
                <motion.div
                  key={product.id}
                  initial={{ opacity: 0, y: 24 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true, margin: '-60px' }}
                  transition={{ delay: index * 0.06, duration: 0.35 }}
                >
                  <Link
                    to={ROUTES.ai}
                    className="neon-card sheen group block h-full"
                    data-selected="false"
                    style={
                      {
                        '--accent': product.accent,
                        '--accent-soft': `rgba(${accentRgb}, 0.3)`,
                      } as React.CSSProperties
                    }
                  >
                    <div
                      className="relative h-28 overflow-hidden sm:h-32"
                      style={{
                        background: `linear-gradient(135deg, rgba(${accentRgb}, 0.32) 0%, #101019 65%, #07070c 100%)`,
                      }}
                    >
                      <span
                        className="absolute inset-x-0 top-0 h-14 animate-scan-line bg-gradient-to-b from-white/25 to-transparent"
                        aria-hidden
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-base-800 via-base-800/30 to-transparent" />

                      <div className="relative z-10 flex h-full items-center justify-center">
                        <span
                          data-surface="dark"
                          className="flex h-12 w-12 items-center justify-center rounded-2xl border border-neon-red/40 bg-black/55 text-neon-crimson shadow-glow backdrop-blur transition-transform duration-300 group-hover:scale-110"
                        >
                          <Icon className="h-6 w-6" aria-hidden />
                        </span>
                      </div>

                      {AI_SECTION_COMING_SOON && (
                        <span
                          data-surface="dark"
                          className="absolute right-2 top-2 z-10 inline-flex items-center gap-1 rounded-full border border-neon-red/40 bg-black/70 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white backdrop-blur"
                        >
                          {AI_SECTION_META.badge}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 p-3 sm:p-3.5">
                      <div className="min-w-0 flex-1">
                        <h3
                          className="card-title line-clamp-2 text-sm font-bold leading-snug text-white"
                          style={{ color: 'var(--card-title, #ffffff)' }}
                          title={product.name}
                        >
                          {product.name}
                        </h3>
                        <p className="mt-0.5 truncate text-[11px] text-slate-400">
                          {product.tagline}
                        </p>
                      </div>
                      <span
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl transition-transform duration-200 group-hover:translate-x-1"
                        style={{ backgroundColor: `rgba(${accentRgb}, 0.18)`, color: product.accent }}
                      >
                        <ChevronRight className="h-4 w-4" aria-hidden />
                      </span>
                    </div>
                  </Link>
                </motion.div>
              );
            })}
          </div>
        </section>
      </div>

      <section className="mx-auto max-w-6xl px-4">
        <div className="neon-card overflow-hidden p-0">
          <div className="grid gap-0 sm:grid-cols-4">
            {[
              { step: '01', title: 'Elige un producto', text: 'Recarga o gift card.' },
              { step: '02', title: 'Completa los datos', text: 'ID del juego o datos de entrega solicitados.' },
              { step: '03', title: 'Paga y pega la referencia', text: 'Pago Móvil BDV, monto exacto.' },
              { step: '04', title: 'Recibe digitalmente', text: 'Seguimiento y entrega desde tu cuenta.' },
            ].map((item, index) => (
              <motion.div
                key={item.step}
                initial={{ opacity: 0, y: 16 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ delay: index * 0.08 }}
                className={`relative p-5 ${
                  index < 3 ? 'border-b border-base-600 sm:border-b-0 sm:border-r' : ''
                }`}
              >
                <span className="font-display text-3xl font-black text-base-500">{item.step}</span>
                <p className="mt-2 text-sm font-bold text-white">{item.title}</p>
                <p className="mt-1 text-xs text-slate-400">{item.text}</p>
              </motion.div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
