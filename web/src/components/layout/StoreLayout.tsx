/** Cascarón de la tienda: cabecera, contenido, navegación inferior y pie. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  AlertTriangle,
  Bell,
  FileText,
  Gamepad2,
  Gift,
  HelpCircle,
  Home,
  Instagram,
  LayoutDashboard,
  LogOut,
  Mail,
  Moon,
  Receipt,
  ShieldCheck,
  ShoppingCart,
  Sparkles,
  Sun,
  Tv,
  User as UserIcon,
  UserX,
  X,
  Menu,
  LifeBuoy,
  MessageCircle,
  Send,
  Coins,
  Users,
  ChevronLeft,
  ChevronRight,
  Volume2,
  VolumeX,
  Snowflake,
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import toast from 'react-hot-toast';
import { authErrorMessage, useAuth } from '@/providers/AuthProvider';
import { useConfig } from '@/providers/ConfigProvider';
import { useTheme } from '@/context/ThemeContext';
import { useCart } from '@/providers/CartProvider';
import { CartDrawer } from '@/components/cart/CartDrawer';
import { WhatsappVerifyNudgeModal } from '@/components/WhatsappVerifyNudgeModal';
import { BrandMark, BrandLockup } from '@/components/common/Brand';
import {
  isChristmasSeason,
  SantaHatIcon,
  useChristmasFx,
} from '@/components/common/ChristmasOverlay';
import { ROUTES } from '@/lib/constants';
import { cn, initials, isImageUrl } from '@/lib/utils';
import { captureCreatorCodeFromUrl } from '@/lib/creatorCode';
import { ActivityTicker } from '@/components/common/ActivityTicker';
import { StoreModals } from '@/components/common/StoreModals';
import { FirstRechargePrompt } from '@/components/common/FirstRechargePrompt';
import { WhatsAppPhoneLinkModal } from '@/components/phone/WhatsAppPhoneLinkModal';
import { RefillChatbot } from '@/features/chatbot';
import { useRechargeTour } from '@/features/tour/useRechargeTour';
import { useCatalog } from '@/hooks/useCatalog';
import { useBodyScrollLock } from '@/hooks/useBodyScrollLock';
import { formatBs, formatRefillCoins } from '@/lib/format';
import { Button, ButtonLink } from '@/components/ui/Button';
import type { StoreNotice } from '@/types/models';
import { resolveNavigationTarget, useSmartStoreNavigate } from '@/lib/scrollTargets';
import { buildTelegramSupportUrl, getActiveSupportChannels } from '@/lib/support';
import {
  isUiSoundEnabled,
  playUiPop,
  setUiSoundEnabled,
  unlockUiAudio,
} from '@/lib/uiSounds';

function Logo() {
  const { enabled: christmasOn } = useChristmasFx();

  return (
    <Link
      to={ROUTES.home}
      className="flex shrink-0 items-center gap-1.5 sm:gap-2.5"
      aria-label="Refill Store"
    >
      <span className="relative inline-flex shrink-0">
        <BrandMark size={30} className="sm:hidden" />
        <BrandMark size={36} className="hidden sm:inline-flex" />
        {christmasOn && (
          <SantaHatIcon className="pointer-events-none absolute left-0 -top-[7px] h-[14px] w-[17px] -rotate-[22deg] drop-shadow-sm" />
        )}
      </span>
      <span className="font-display text-[15px] font-bold leading-none text-white sm:text-lg">
        Refill<span className="gradient-text">Store</span>
      </span>
    </Link>
  );
}

function RateChip() {
  const { config } = useConfig();
  if (!config) return null;

  return (
    <span className="hidden items-center gap-1.5 rounded-full border border-base-600 bg-base-800/80 px-3 py-1.5 text-xs font-medium text-slate-300 sm:inline-flex">
      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
      Tasa {formatBs(config.rate)}
    </span>
  );
}

function Header({ onOpenMenu }: { onOpenMenu: () => void }) {
  const { user, me, isStaff } = useAuth();
  const { totalUnits, openDrawer } = useCart();
  const tour = useRechargeTour();
  const [soundOn, setSoundOn] = useState(() => isUiSoundEnabled());

  // El AudioContext sólo se crea tras la primera interacción del usuario
  // (política de autoplay de los navegadores).
  useEffect(() => {
    const unlock = () => unlockUiAudio();
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  const toggleSound = () => {
    const next = !soundOn;
    setUiSoundEnabled(next);
    setSoundOn(next);
    if (next) playUiPop();
  };

  return (
    <header className="border-b border-base-600/70 bg-base-900/90 backdrop-blur-lg">
      <div className="safe-top mx-auto flex h-14 max-w-6xl items-center justify-between gap-1.5 px-3 sm:gap-3 sm:px-4">
        <Logo />

        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          <button
            type="button"
            onClick={() => tour.start(0)}
            className="hidden h-9 items-center gap-1.5 rounded-xl border border-neon-red/30 bg-neon-red/10 px-2.5 text-xs font-bold text-neon-crimson transition hover:bg-neon-red/20 sm:flex"
            aria-label="Enséñame a comprar, paso a paso"
            title="Enséñame a comprar, paso a paso"
          >
            <span aria-hidden>🎓</span>
            <span className="hidden md:inline">Cómo comprar</span>
          </button>

          <button
            type="button"
            onClick={toggleSound}
            className="flex h-8 w-8 items-center justify-center rounded-xl text-slate-300 transition hover:bg-base-700 hover:text-white sm:h-9 sm:w-9"
            aria-label={soundOn ? 'Silenciar sonidos de la interfaz' : 'Activar sonidos de la interfaz'}
            aria-pressed={soundOn}
            title={soundOn ? 'Silenciar sonidos' : 'Activar sonidos'}
          >
            {soundOn ? (
              <Volume2 className="h-[18px] w-[18px] sm:h-5 sm:w-5" aria-hidden />
            ) : (
              <VolumeX className="h-[18px] w-[18px] sm:h-5 sm:w-5" aria-hidden />
            )}
          </button>

          <RateChip />

          <button
            type="button"
            onClick={openDrawer}
            className="relative flex h-8 w-8 items-center justify-center rounded-xl text-slate-300 transition hover:bg-base-700 hover:text-white sm:h-9 sm:w-9"
            aria-label={`Abrir carrito (${totalUnits})`}
            title="Carrito"
          >
            <ShoppingCart className="h-[18px] w-[18px] sm:h-5 sm:w-5" aria-hidden />
            {totalUnits > 0 && (
              <span className="absolute right-0 top-0 flex h-4 min-w-4 items-center justify-center rounded-full bg-neon-red px-1 text-[10px] font-bold text-white sm:right-1 sm:top-1">
                {totalUnits > 99 ? '99+' : totalUnits}
              </span>
            )}
          </button>

          {user ? (
            <>
              <Link
                to={ROUTES.notifications}
                className="relative flex h-8 w-8 items-center justify-center rounded-xl text-slate-300 transition hover:bg-base-700 hover:text-white sm:h-9 sm:w-9"
                aria-label="Notificaciones"
              >
                <Bell className="h-[18px] w-[18px] sm:h-5 sm:w-5" aria-hidden />
                {(me?.unreadNotifications ?? 0) > 0 && (
                  <span className="absolute right-0 top-0 flex h-4 min-w-4 items-center justify-center rounded-full bg-neon-red px-1 text-[10px] font-bold text-white sm:right-1.5 sm:top-1.5">
                    {me!.unreadNotifications > 9 ? '9+' : me!.unreadNotifications}
                  </span>
                )}
              </Link>

              {isStaff && (
                <Link
                  to={ROUTES.admin}
                  className="hidden h-9 items-center gap-1.5 rounded-xl border border-neon-red/40 bg-neon-red/10 px-3 text-xs font-semibold text-neon-crimson transition hover:bg-neon-red/20 sm:flex"
                >
                  <ShieldCheck className="h-4 w-4" aria-hidden />
                  Panel
                </Link>
              )}

              <button
                type="button"
                onClick={onOpenMenu}
                className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-base-500 bg-base-700 text-[11px] font-bold text-white sm:h-9 sm:w-9 sm:text-xs"
                aria-label="Abrir menú de cuenta"
              >
                {me?.profile.photoURL ? (
                  <img
                    src={me.profile.photoURL}
                    alt=""
                    className="h-full w-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  initials(me?.profile.displayName ?? user.displayName)
                )}
              </button>
            </>
          ) : (
            <>
              <ButtonLink to={ROUTES.login} size="sm" variant="primary" className="shrink-0">
                Entrar
              </ButtonLink>
              <button
                type="button"
                onClick={onOpenMenu}
                className="flex h-8 w-8 items-center justify-center rounded-xl text-slate-300 transition hover:bg-base-700 sm:hidden"
                aria-label="Abrir menú"
              >
                <Menu className="h-[18px] w-[18px]" aria-hidden />
              </button>
            </>
          )}
        </div>
      </div>
    </header>
  );
}

const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.refillstore.app';

function GooglePlayIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 466 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        fill="#EA4335"
        d="M199.9 237.8 1.4 470.17c7.22 24.57 30.16 41.81 55.8 41.81 11.16 0 20.93-2.79 29.3-8.37l244.16-139.46L199.9 237.8z"
      />
      <path
        fill="#FBBC04"
        d="m433.91 205.1-104.65-60-111.61 110.22 113.01 108.83 104.64-58.6c18.14-9.77 30.7-29.3 30.7-50.23-1.4-20.93-13.95-40.46-32.09-50.22z"
      />
      <path
        fill="#34A853"
        d="M199.42 273.45 329.27 145.1 87.9 8.37C79.53 2.79 68.36 0 57.2 0 30.7 0 6.98 18.14 1.4 41.86l198.02 231.59z"
      />
      <path
        fill="#4285F4"
        d="M1.39 41.86C0 46.04 0 51.63 0 57.2v397.64c0 5.57 0 9.76 1.4 15.34l216.27-214.86L1.39 41.86z"
      />
    </svg>
  );
}

function CategoryNav() {
  // Central One no vende game keys: el enlace sólo aparece si el catálogo
  // tiene alguna (p. ej. creada a mano). Mientras carga se omite para no
  // mostrar un enlace que luego desaparece.
  const catalog = useCatalog();
  const hasGameKeys = (catalog.data?.familyCounts?.game_key ?? 0) > 0;
  const hasStreaming = (catalog.data?.familyCounts?.streaming ?? 0) > 0;
  const hasIa = (catalog.data?.familyCounts?.ia ?? 0) > 0;
  const links = [
    { to: ROUTES.family('topup'), label: 'Juegos' },
    { to: ROUTES.family('gift_card'), label: 'Gift cards' },
    ...(hasStreaming ? [{ to: ROUTES.family('streaming'), label: 'Streaming' }] : []),
    ...(hasIa ? [{ to: ROUTES.family('ia'), label: 'IA' }] : []),
    ...(hasGameKeys ? [{ to: ROUTES.family('game_key'), label: 'Game key' }] : []),
  ];

  return (
    <nav
      className="hidden border-b border-base-600/60 bg-base-900/90 backdrop-blur-lg md:block"
      aria-label="Catálogo"
    >
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-center gap-2 px-3 py-2 sm:flex-nowrap sm:justify-start sm:px-4">
        {links.map((link) => (
          <NavLink
            key={link.to}
            to={link.to}
            className={({ isActive }) => cn(
              'shrink-0 rounded-full border px-3 py-1.5 text-xs font-bold transition sm:px-4',
              isActive
                ? 'border-neon-red bg-neon-red/15 text-white'
                : 'border-base-600 bg-base-800/70 text-slate-300 hover:border-neon-red/50 hover:text-white'
            )}
          >
            {link.label}
          </NavLink>
        ))}

        <a
          href={PLAY_STORE_URL}
          target="_blank"
          rel="noopener noreferrer"
          title="Descargar app oficial en Google Play"
          className="app-cta-shake hidden shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-base-600 bg-base-800/70 px-3 py-1.5 text-xs font-bold text-slate-300 transition hover:border-neon-red/50 hover:bg-base-800 hover:text-white md:ml-auto md:inline-flex md:px-4"
        >
          <GooglePlayIcon className="h-3.5 w-3.5 shrink-0" />
          <span>Descargar App</span>
        </a>
      </div>
    </nav>
  );
}

function AccountDrawer({
  open,
  onClose,
  onNavigate,
}: {
  open: boolean;
  onClose: () => void;
  onNavigate: () => void;
}) {
  const { user, me, isStaff, signOut } = useAuth();
  const { isLight, toggleTheme } = useTheme();
  const { enabled: christmasOn, toggle: toggleChristmas } = useChristmasFx();
  const showChristmasToggle = isChristmasSeason();

  const tour = useRechargeTour();

  if (!open) return null;

  const links = [
    { to: ROUTES.account, label: 'Mi cuenta', icon: UserIcon },
    { to: ROUTES.orders, label: 'Mis órdenes', icon: Receipt },
    { to: ROUTES.wallet, label: 'RefillCoins', icon: Coins },
    { to: ROUTES.playerIds, label: 'Mis cuentas guardadas', icon: Gamepad2 },
    { to: ROUTES.referrals, label: 'Referidos', icon: Users },
    { to: ROUTES.support, label: 'Soporte', icon: LifeBuoy },
  ];

  return (
    <div className="fixed inset-0 z-50 overscroll-none sm:justify-end">
      <div
        className="absolute inset-0 touch-none overscroll-none bg-black/70 backdrop-blur-sm"
        onClick={onClose}
      />

      <aside className="absolute right-0 top-0 flex h-screen supports-[height:100dvh]:h-[100dvh] w-full max-w-xs flex-col overflow-hidden overscroll-none border-l border-base-600 bg-base-800 shadow-2xl animate-slide-up">
        <div className="flex items-center justify-between border-b border-base-600 px-4 py-4">
          <span className="text-sm font-semibold text-white">Menú</span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-base-700 hover:text-white"
            aria-label="Cerrar menú"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>

        {user && me && (
          <div className="border-b border-base-600 px-4 py-4">
            <div className="flex items-center gap-3">
              <span className="flex h-11 w-11 items-center justify-center overflow-hidden rounded-xl bg-base-700 text-sm font-bold text-white">
                {me.profile.photoURL ? (
                  <img
                    src={me.profile.photoURL}
                    alt=""
                    className="h-full w-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  initials(me.profile.displayName)
                )}
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-white">
                  {me.profile.displayName ?? 'Jugador'}
                </p>
                <p className="truncate text-xs text-slate-400">{me.profile.email}</p>
              </div>
            </div>

            {me.profile.walletBalanceUsd > 0 && (
              <div className="mt-3 flex items-center justify-between rounded-xl border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                <span className="flex items-center gap-1.5 font-medium">
                  <Coins className="h-3.5 w-3.5 text-amber-400" />
                  RefillCoins:
                </span>
                <strong className="font-bold text-amber-200">{formatRefillCoins(me.profile.walletBalanceUsd)}</strong>
              </div>
            )}
          </div>
        )}

        <nav className="flex-1 overflow-y-auto overscroll-y-contain p-3">
          {user ? (
            <ul className="space-y-1">
              {links.map((link) => (
                <li key={link.to}>
                  <NavLink
                    to={link.to}
                    onClick={onNavigate}
                    className={({ isActive }) =>
                      cn(
                        'flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition',
                        isActive
                          ? 'bg-neon-red/15 text-neon-crimson'
                          : 'text-slate-300 hover:bg-base-700 hover:text-white'
                      )
                    }
                  >
                    <link.icon className="h-5 w-5" aria-hidden />
                    {link.label}
                  </NavLink>
                </li>
              ))}

              {isStaff && (
                <li>
                  <NavLink
                    to={ROUTES.admin}
                    onClick={onNavigate}
                    className="flex items-center gap-3 rounded-xl border border-neon-red/30 bg-neon-red/10 px-3 py-2.5 text-sm font-semibold text-neon-crimson"
                  >
                    <LayoutDashboard className="h-5 w-5" aria-hidden />
                    Panel de administración
                  </NavLink>
                </li>
              )}
            </ul>
          ) : (
            <div className="space-y-3 px-1 py-4">
              <p className="text-sm text-slate-400">
                Inicia sesión con Google para comprar, ver tu historial y guardar tus IDs.
              </p>
              <ButtonLink to={ROUTES.login} fullWidth onClick={onNavigate}>
                Iniciar sesión
              </ButtonLink>
            </div>
          )}
        </nav>

        <div className="space-y-3 border-t border-base-600 px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-base-700 text-neon-crimson">
                {isLight ? (
                  <Sun className="h-4 w-4" aria-hidden />
                ) : (
                  <Moon className="h-4 w-4" aria-hidden />
                )}
              </span>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white">Modo claro</p>
                <p className="text-xs text-slate-400">{isLight ? 'Claro' : 'Oscuro'}</p>
              </div>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={isLight}
              aria-label="Cambiar entre modo oscuro y modo claro"
              onClick={toggleTheme}
              className={cn(
                'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-red/60',
                isLight ? 'border-neon-red bg-neon-red' : 'border-base-500 bg-base-500'
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform duration-200',
                  isLight ? 'translate-x-[22px]' : 'translate-x-1'
                )}
              />
            </button>
          </div>

          {showChristmasToggle && (
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span
                  className={cn(
                    'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-base-700 transition-colors',
                    christmasOn ? 'text-sky-400' : 'text-slate-400'
                  )}
                >
                  <Snowflake className="h-4 w-4" aria-hidden />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-white">Modo Navidad</p>
                  <p className="text-xs text-slate-400">
                    {christmasOn ? 'Activado' : 'Desactivado'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={christmasOn}
                aria-label="Activar o desactivar modo Navidad"
                onClick={toggleChristmas}
                className={cn(
                  'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/60',
                  christmasOn ? 'border-sky-500 bg-sky-500' : 'border-base-500 bg-base-500'
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    'pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform duration-200',
                    christmasOn ? 'translate-x-[22px]' : 'translate-x-1'
                  )}
                />
              </button>
            </div>
          )}
        </div>

        <div className="safe-bottom space-y-2 border-t border-base-600 p-3">
          <Button
            variant="secondary"
            size="sm"
            fullWidth
            onClick={() => {
              onClose();
              tour.start(0);
            }}
          >
            🎓 Enséñame a comprar, paso a paso
          </Button>
          {user && (
            <Button
              variant="ghost"
              size="sm"
              fullWidth
              leftIcon={<LogOut className="h-4 w-4" aria-hidden />}
              onClick={() => {
                onClose();
                void signOut();
              }}
            >
              Cerrar sesión
            </Button>
          )}
        </div>
      </aside>
    </div>
  );
}

const BOTTOM_LINKS = [
  { to: ROUTES.home, label: 'Inicio', icon: Home, end: true },
  { to: ROUTES.orders, label: 'Órdenes', icon: Receipt, end: false },
  { to: ROUTES.support, label: 'Soporte', icon: LifeBuoy, end: false },
  { to: ROUTES.account, label: 'Cuenta', icon: UserIcon, end: false },
];

function BottomNav() {
  return (
    <nav className="safe-bottom fixed inset-x-0 bottom-0 z-40 border-t border-base-600/70 bg-base-900/90 backdrop-blur-lg md:hidden">
      <ul className="mx-auto flex max-w-lg items-stretch justify-around px-2 pt-1.5">
        {BOTTOM_LINKS.map((link) => (
          <li key={link.to} className="flex-1">
            <NavLink
              to={link.to}
              end={link.end}
              className={({ isActive }) =>
                cn(
                  'flex flex-col items-center gap-1 rounded-xl px-2 py-1.5 text-[11px] font-medium transition',
                  isActive ? 'text-neon-crimson' : 'text-slate-500 hover:text-slate-300'
                )
              }
            >
              {({ isActive }) => (
                <>
                  <link.icon
                    className={cn('h-5 w-5', isActive && 'drop-shadow-[0_0_8px_rgba(240,48,48,0.8)]')}
                    aria-hidden
                  />
                  {link.label}
                </>
              )}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function Footer() {
  const { config } = useConfig();
  const { showWhatsapp, showTelegram } = getActiveSupportChannels(config);

  return (
    <footer className="mt-16 border-t border-base-600/70 bg-base-900/50">
      <div className="mx-auto max-w-6xl px-4 pb-44 pt-8 md:pb-24">
        <div className="flex flex-col gap-6 sm:flex-row sm:items-start sm:justify-between">
          <div className="max-w-xs">
            <Link to={ROUTES.home} aria-label="Refill Store">
              <BrandLockup width={176} />
            </Link>
            <p className="mt-3 text-sm text-slate-400">
              {config?.tagline ?? 'Recargas al instante para tus juegos favoritos.'}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-6 text-sm sm:gap-8">
            <div>
              <p className="mb-2.5 font-semibold text-white">Tienda</p>
              <ul className="space-y-2 text-slate-400">
                <li>
                  <Link
                    to={ROUTES.home}
                    className="group inline-flex items-center gap-2 transition-colors hover:text-white"
                  >
                    <Home className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-colors group-hover:text-white" aria-hidden />
                    <span>Inicio</span>
                  </Link>
                </li>
                <li>
                  <Link
                    to={ROUTES.orders}
                    className="group inline-flex items-center gap-2 transition-colors hover:text-white"
                  >
                    <Receipt className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-colors group-hover:text-white" aria-hidden />
                    <span>Mis órdenes</span>
                  </Link>
                </li>
                <li>
                  <Link
                    to={ROUTES.faq}
                    className="group inline-flex items-center gap-2 transition-colors hover:text-white"
                  >
                    <HelpCircle className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-colors group-hover:text-white" aria-hidden />
                    <span>Preguntas frecuentes</span>
                  </Link>
                </li>
                <li>
                  <Link
                    to={ROUTES.privacy}
                    className="group inline-flex items-center gap-2 transition-colors hover:text-white"
                  >
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-colors group-hover:text-white" aria-hidden />
                    <span>Política de privacidad</span>
                  </Link>
                </li>
                <li>
                  <Link
                    to={ROUTES.terms}
                    className="group inline-flex items-center gap-2 transition-colors hover:text-white"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-colors group-hover:text-white" aria-hidden />
                    <span>Términos y condiciones</span>
                  </Link>
                </li>
                <li>
                  <Link
                    to={ROUTES.accountDeletion}
                    className="group inline-flex items-center gap-2 transition-colors hover:text-white"
                  >
                    <UserX className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-colors group-hover:text-white" aria-hidden />
                    <span>Eliminar mi cuenta</span>
                  </Link>
                </li>
              </ul>
            </div>
            <div>
              <p className="mb-2.5 font-semibold text-white">Contacto</p>
              <ul className="space-y-2 text-slate-400">
                <li>
                  <a
                    href={PLAY_STORE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group inline-flex items-center gap-2 transition-colors hover:text-white"
                  >
                    <GooglePlayIcon className="h-3.5 w-3.5 shrink-0 opacity-85 transition-opacity group-hover:opacity-100" />
                    <span>App para Android</span>
                  </a>
                </li>
                {showWhatsapp && config?.supportUrl && (
                  <li>
                    <a
                      href={config.supportUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group inline-flex items-center gap-2 transition-colors hover:text-white"
                    >
                      <MessageCircle className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-colors group-hover:text-white" aria-hidden />
                      <span>WhatsApp</span>
                    </a>
                  </li>
                )}
                {showTelegram && (
                  <li>
                    <a
                      href={buildTelegramSupportUrl(config)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group inline-flex items-center gap-2 transition-colors hover:text-white"
                    >
                      <Send className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-colors group-hover:text-white" aria-hidden />
                      <span>Telegram (Bot 24/7)</span>
                    </a>
                  </li>
                )}
                {config?.contact.instagram && (
                  <li>
                    <a
                      href={`https://instagram.com/${config.contact.instagram.replace('@', '')}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group inline-flex items-center gap-2 transition-colors hover:text-white"
                    >
                      <Instagram className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-colors group-hover:text-white" aria-hidden />
                      <span>Instagram</span>
                    </a>
                  </li>
                )}
                <li>
                  <a
                    href={`mailto:${config?.contact?.email || 'soporte@recargasrefillstore.com'}`}
                    className="group inline-flex items-center gap-2 break-all text-xs transition-colors hover:text-white sm:text-sm"
                  >
                    <Mail className="h-3.5 w-3.5 shrink-0 text-slate-500 transition-colors group-hover:text-white" aria-hidden />
                    <span>{config?.contact?.email || 'soporte@recargasrefillstore.com'}</span>
                  </a>
                </li>
              </ul>
            </div>
          </div>
        </div>

        <p className="mt-8 border-t border-base-600/70 pt-5 text-xs text-slate-500">
          © {new Date().getFullYear()} {config?.storeName ?? 'Refill Store'}. Los nombres y logos de
          los juegos pertenecen a sus respectivos dueños. No somos un servicio oficial.
        </p>
      </div>
    </footer>
  );
}

function isPhoneLinkNotice(notice: StoreNotice): boolean {
  const navTarget = resolveNavigationTarget(notice.linkUrl, notice.scrollTarget);
  if (navTarget.scrollTarget === 'telefono') return true;
  const combined = `${notice.text ?? ''} ${notice.highlightText ?? ''} ${notice.linkText ?? ''}`;
  return /vincula.*(tel[eé]fono|whatsapp)/i.test(combined);
}

function AnnouncementBar({ onOpenPhoneLink }: { onOpenPhoneLink?: () => void }) {
  const { config } = useConfig();
  const { user, me } = useAuth();
  const location = useLocation();
  const smartNavigate = useSmartStoreNavigate();
  const hasVerifiedPhone = Boolean(user && me?.profile?.phoneVerified === true);
  const activeNotices = useMemo<StoreNotice[]>(() => {
    const stored = Array.isArray(config?.announcement.notices) ? config.announcement.notices : [];
    const list =
      stored.length === 0
        ? config?.announcement.text?.trim()
          ? [{ id: 'legacy-announcement', text: config.announcement.text.trim(), active: true }]
          : []
        : stored.filter((notice) => notice.active && notice.text.trim());
    return hasVerifiedPhone ? list.filter((notice) => !isPhoneLinkNotice(notice)) : list;
  }, [config?.announcement.notices, config?.announcement.text, hasVerifiedPhone]);
  const intervalMs = Math.min(60, Math.max(2, config?.announcement.intervalSeconds ?? 5)) * 1000;
  const [currentIndex, setCurrentIndex] = useState(0);

  useEffect(() => {
    setCurrentIndex((current) => (current >= activeNotices.length ? 0 : current));
  }, [activeNotices.length]);

  useEffect(() => {
    if (activeNotices.length <= 1) return;
    const timer = window.setInterval(() => {
      setCurrentIndex((index) => (index + 1) % activeNotices.length);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [activeNotices.length, intervalMs]);

  if (!config?.announcement.enabled || activeNotices.length === 0) return null;
  // En el checkout distrae: allí lo que importa es el monto y la referencia.
  if (location.pathname.startsWith('/comprar')) return null;

  const notice = activeNotices[currentIndex] ?? activeNotices[0];
  const navTarget = resolveNavigationTarget(notice.linkUrl, notice.scrollTarget);
  const isExternal = navTarget.isExternal;
  const opensPhoneLinkModal = Boolean(user && !hasVerifiedPhone && isPhoneLinkNotice(notice) && onOpenPhoneLink);

  const innerContent = (
    <div className="flex min-w-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 break-words">
      {notice.iconUrl || (notice.icon && isImageUrl(notice.icon)) ? (
        <img
          src={notice.iconUrl || notice.icon}
          alt=""
          className="inline-block h-5 w-auto max-w-[28px] object-contain shrink-0 rounded-sm"
        />
      ) : notice.icon ? (
        <span aria-hidden="true">{notice.icon}</span>
      ) : null}
      {notice.badge && (
        <span className="rounded bg-neon-red/20 px-1.5 py-0.5 text-[10px] font-bold tracking-wider text-neon-crimson border border-neon-red/30">
          {notice.badge}
        </span>
      )}
      <span className="text-slate-200">
        {notice.text}{' '}
        {notice.highlightText && (
          <strong className="font-semibold text-neon-crimson">
            {notice.highlightText}
          </strong>
        )}
      </span>
      {notice.linkText && (
        <span className="ml-1 inline-flex items-center gap-0.5 font-medium text-neon-crimson underline underline-offset-2 hover:text-white transition-colors">
          {notice.linkText} <ChevronRight className="h-3 w-3" aria-hidden="true" />
        </span>
      )}
    </div>
  );

  const content = opensPhoneLinkModal ? (
    <button
      type="button"
      onClick={() => onOpenPhoneLink?.()}
      className="block w-full cursor-pointer hover:opacity-90"
    >
      {innerContent}
    </button>
  ) : navTarget.fullHref ? (
    isExternal ? (
      <a
        href={navTarget.fullHref}
        target="_blank"
        rel="noopener noreferrer"
        className="block hover:opacity-90"
      >
        {innerContent}
      </a>
    ) : (
      <Link
        to={navTarget.fullHref}
        onClick={(event) => {
          if (!event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) {
            event.preventDefault();
            smartNavigate(notice.linkUrl, notice.scrollTarget);
          }
        }}
        className="block hover:opacity-90"
      >
        {innerContent}
      </Link>
    )
  ) : (
    innerContent
  );

  return (
    <div
      className="relative flex min-h-[36px] items-center justify-center overflow-hidden border-b border-neon-red/20 bg-gradient-to-r from-base-900 via-base-800 to-base-900 px-3 py-1.5 text-center text-xs text-slate-200 shadow-[inset_0_1px_0_rgba(240,48,48,0.15)] sm:px-4 sm:py-2 sm:text-sm"
      aria-live="polite"
      aria-atomic="true"
    >
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,_var(--tw-gradient-stops))] from-neon-red/10 via-transparent to-transparent" />

      <AnimatePresence mode="wait">
        <motion.div
          key={notice.id}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -8 }}
          transition={{ duration: 0.3 }}
        >
          {content}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

function StaffMaintenanceBanner() {
  const { isStaff } = useAuth();
  const { effectiveMaintenanceMode, maintenanceSource } = useConfig();

  if (!isStaff || !effectiveMaintenanceMode) return null;

  const sourceLabel =
    maintenanceSource === 'central_one_auto' || maintenanceSource === 'central_one_sync'
      ? 'Central One (automático)'
      : 'Modo manual';

  return (
    <div
      role="status"
      className="border-b border-amber-500/30 bg-amber-500/15 px-4 py-2 text-center text-xs font-medium text-amber-200"
    >
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-center gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-1.5">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden />
          <span>
            Tienda en mantenimiento activo · Origen:{' '}
            <strong className="font-semibold text-amber-100">{sourceLabel}</strong>
          </span>
        </span>
        <Link
          to={ROUTES.adminSettings}
          className="font-semibold text-amber-100 underline underline-offset-2 hover:text-white"
        >
          Configuración
        </Link>
      </div>
    </div>
  );
}

function EmailVerificationBanner() {
  const { user, me, emailVerified, resendVerificationEmail, checkEmailVerification } = useAuth();
  const [resending, setResending] = useState(false);
  const [checking, setChecking] = useState(false);

  if (!user || emailVerified || me?.profile?.requireEmailVerification !== true) {
    return null;
  }

  const handleResend = async () => {
    setResending(true);
    try {
      await resendVerificationEmail();
      toast.success('Correo de verificación reenviado. Revisa tu bandeja o spam.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : authErrorMessage(error));
    } finally {
      setResending(false);
    }
  };

  const handleCheck = async () => {
    setChecking(true);
    try {
      const ok = await checkEmailVerification();
      if (ok) {
        toast.success('¡Correo verificado! Ya puedes crear órdenes.');
      } else {
        toast.error('Aún no aparece verificado. Abre el enlace en tu correo y vuelve a intentar.');
      }
    } catch (error) {
      toast.error(authErrorMessage(error));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div
      role="status"
      className="border-b border-amber-500/30 bg-amber-500/15 px-4 py-2.5 text-xs text-amber-100"
    >
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 font-medium">
          <Mail className="h-4 w-4 shrink-0 text-amber-300" aria-hidden />
          <span>
            Verifica tu correo (<strong className="font-semibold text-white">{user.email}</strong>) desde el enlace
            que enviamos a tu bandeja para poder crear órdenes.
          </span>
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleResend}
            disabled={resending || checking}
            className="rounded-lg border border-amber-400/40 bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold text-amber-100 transition hover:bg-amber-500/30 disabled:opacity-50"
          >
            {resending ? 'Enviando...' : 'Reenviar correo de verificación'}
          </button>
          <button
            type="button"
            onClick={handleCheck}
            disabled={resending || checking}
            className="rounded-lg bg-amber-400 px-2.5 py-1 text-[11px] font-bold text-slate-950 transition hover:bg-amber-300 disabled:opacity-50"
          >
            {checking ? 'Verificando...' : 'Ya verifiqué, actualizar'}
          </button>
        </div>
      </div>
    </div>
  );
}

const MOBILE_DOCK_ITEMS = [
  { to: ROUTES.family('topup'), label: 'Juegos', icon: Gamepad2 },
  { to: ROUTES.family('gift_card'), label: 'Gift cards', icon: Gift },
  { to: ROUTES.family('streaming'), label: 'Streaming', icon: Tv },
  { to: ROUTES.family('ia'), label: 'IA', icon: Sparkles },
] as const;

function MobileCategoryDock() {
  const location = useLocation();
  const { isLight } = useTheme();
  const [open, setOpen] = useState(false);

  // Cerrar automáticamente al cambiar de ruta.
  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);

  // Cerrar con Escape cuando está abierto.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  // No estorbar en checkout/pago, orden, login ni rutas administrativas.
  const pathname = location.pathname;
  if (
    pathname.startsWith('/comprar') ||
    pathname.startsWith('/carrito') ||
    pathname.startsWith('/checkout/carrito') ||
    pathname.startsWith('/orden') ||
    pathname.startsWith('/admin') ||
    pathname.startsWith('/entrar')
  ) {
    return null;
  }

  const surfaceClass = isLight
    ? 'border-neon-red/45 bg-white/95 text-slate-900 shadow-lg shadow-slate-900/15 backdrop-blur-md'
    : 'border-neon-red/50 bg-[#0A0A0D]/95 text-white shadow-lg shadow-black/60 backdrop-blur-md';
  const dividerClass = isLight ? 'border-slate-900/10' : 'border-white/10';
  const chevronClass = isLight ? 'text-neon-red' : 'text-neon-crimson';

  return (
    <>
      {open && (
        <button
          type="button"
          aria-label="Cerrar categorías"
          onClick={() => setOpen(false)}
          className="fixed inset-0 z-[34] cursor-default bg-transparent md:hidden"
        />
      )}

      <div
        className="fixed left-0 top-[68px] z-[35] md:hidden"
        style={{ top: 'calc(var(--store-header-height, 3.5rem) + 12px)' }}
      >
        <AnimatePresence mode="wait" initial={false}>
          {!open ? (
            <motion.button
              key="collapsed"
              type="button"
              initial={{ x: -24, opacity: 0 }}
              animate={{ x: 0, opacity: 1 }}
              exit={{ x: -24, opacity: 0 }}
              transition={{ duration: 0.18, ease: 'easeOut' }}
              onClick={() => setOpen(true)}
              aria-label="Abrir categorías y descarga de la app"
              aria-expanded={false}
              data-surface={isLight ? undefined : 'dark'}
              className={cn(
                'flex h-12 w-7 items-center justify-center rounded-r-xl border border-l-0 transition active:scale-95',
                surfaceClass
              )}
            >
              <ChevronRight className={cn('h-4 w-4', chevronClass)} aria-hidden />
            </motion.button>
          ) : (
            <motion.div
              key="expanded"
              initial={{ x: -180, opacity: 0 }}
              animate={{ x: 0, opacity: 1 }}
              exit={{ x: -180, opacity: 0 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
              data-surface={isLight ? undefined : 'dark'}
              className={cn(
                'flex w-[min(calc(100vw-16px),296px)] items-stretch overflow-hidden rounded-r-2xl border border-l-0',
                surfaceClass
              )}
            >
              <nav aria-label="Categorías y app" className="grid flex-1 grid-cols-2 gap-1.5 p-2">
                {MOBILE_DOCK_ITEMS.map(({ to, label, icon: Icon }) => (
                  <NavLink
                    key={to}
                    to={to}
                    onClick={() => setOpen(false)}
                    className={({ isActive }) =>
                      cn(
                        'flex min-w-0 items-center justify-center gap-1.5 rounded-xl border px-2.5 py-2 text-xs font-bold transition active:scale-[0.98]',
                        isActive
                          ? isLight
                            ? 'border-neon-red bg-neon-red/12 text-red-700'
                            : 'border-neon-red bg-neon-red/20 text-white'
                          : isLight
                            ? 'border-slate-200 bg-slate-50 text-slate-800 hover:border-neon-red/40'
                            : 'border-white/10 bg-white/[0.04] text-slate-200 hover:border-neon-red/40 hover:text-white'
                      )
                    }
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span className="truncate">{label}</span>
                  </NavLink>
                ))}

                <a
                  href={PLAY_STORE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setOpen(false)}
                  title="Descargar app oficial en Google Play"
                  className={cn(
                    'col-span-2 flex items-center justify-center gap-2 rounded-xl border px-3 py-2 text-xs font-bold transition active:scale-[0.98]',
                    isLight
                      ? 'border-neon-red/35 bg-neon-red/10 text-red-700 hover:bg-neon-red/15'
                      : 'border-neon-red/40 bg-neon-red/15 text-white hover:bg-neon-red/25'
                  )}
                >
                  <GooglePlayIcon className="h-4 w-4 shrink-0" />
                  <span>Descargar App</span>
                </a>
              </nav>

              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Ocultar categorías"
                className={cn(
                  'flex min-w-[36px] items-center justify-center border-l px-2 transition active:scale-95',
                  dividerClass,
                  isLight
                    ? 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    : 'text-slate-300 hover:bg-white/10 hover:text-white'
                )}
              >
                <ChevronLeft className="h-4 w-4" aria-hidden />
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  );
}

export function StoreLayout() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [phoneLinkOpen, setPhoneLinkOpen] = useState(false);
  const { me } = useAuth();
  const location = useLocation();
  const skipScrollRestoreRef = useRef(false);
  const previousPathRef = useRef(location.pathname);
  const stickyHeaderRef = useRef<HTMLDivElement>(null);
  const showTicker = !location.pathname.startsWith('/comprar');

  useEffect(() => {
    const node = stickyHeaderRef.current;
    if (!node) return;
    const syncHeaderHeight = () => {
      const nextHeight = Math.ceil(node.getBoundingClientRect().height);
      if (nextHeight > 0) {
        document.documentElement.style.setProperty('--store-header-height', `${nextHeight}px`);
      }
    };
    syncHeaderHeight();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', syncHeaderHeight);
      return () => {
        window.removeEventListener('resize', syncHeaderHeight);
        document.documentElement.style.removeProperty('--store-header-height');
      };
    }
    const observer = new ResizeObserver(syncHeaderHeight);
    observer.observe(node);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty('--store-header-height');
    };
  }, []);

  useBodyScrollLock(menuOpen, {
    skipRestore: () => skipScrollRestoreRef.current,
  });

  const openMenu = useCallback(() => {
    skipScrollRestoreRef.current = false;
    setMenuOpen(true);
  }, []);

  const closeMenu = useCallback(() => {
    skipScrollRestoreRef.current = false;
    setMenuOpen(false);
  }, []);

  // Al navegar desde el menú, la nueva vista arranca arriba en vez de volver
  // al scrollY de la página anterior.
  const closeMenuForNavigation = useCallback(() => {
    skipScrollRestoreRef.current = true;
    setMenuOpen(false);
  }, []);

  // Si la ruta cambia con el drawer abierto (p. ej. atrás/adelante del
  // navegador), ciérralo y libera el scroll sin restaurar la posición vieja.
  useEffect(() => {
    if (previousPathRef.current === location.pathname) return;
    previousPathRef.current = location.pathname;
    if (menuOpen) {
      skipScrollRestoreRef.current = true;
      setMenuOpen(false);
    }
  }, [location.pathname, menuOpen]);

  // El código del creador llega por `?c=` en el enlace que él comparte. Se
  // guarda al aterrizar, en cualquier página, porque el cliente puede entrar
  // directo a un juego y no pasar nunca por el inicio.
  useEffect(() => {
    captureCreatorCodeFromUrl();
  }, []);

  return (
    <div className="flex min-h-dvh w-full max-w-full flex-col overflow-x-clip">
      <div ref={stickyHeaderRef} className="sticky top-0 z-40 w-full">
        <StaffMaintenanceBanner />
        <Header onOpenMenu={openMenu} />
        <EmailVerificationBanner />
        <CategoryNav />
        <AnnouncementBar onOpenPhoneLink={() => setPhoneLinkOpen(true)} />
        {showTicker && <ActivityTicker />}
      </div>

      {/* pb-24 deja aire para la navegación inferior en móvil. */}
      <main className="w-full max-w-full flex-1 overflow-x-clip pb-24 md:pb-0">
        <Outlet />
      </main>

      <StoreModals />
      <FirstRechargePrompt />
      <WhatsAppPhoneLinkModal
        open={phoneLinkOpen}
        onClose={() => setPhoneLinkOpen(false)}
        currentPhone={me?.profile?.phone}
        isVerified={me?.profile?.phoneVerified === true}
      />
      <WhatsappVerifyNudgeModal />

      <Footer />
      <BottomNav />
      <MobileCategoryDock />
      <RefillChatbot />
      <AccountDrawer open={menuOpen} onClose={closeMenu} onNavigate={closeMenuForNavigation} />
      <CartDrawer />
    </div>
  );
}
