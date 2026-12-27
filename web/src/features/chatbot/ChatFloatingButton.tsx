import { useState, useEffect, type CSSProperties } from 'react';
import { useLocation } from 'react-router-dom';
import { MessageCircle } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { useDualBotConfig } from './useChatbotConfig';
import { useRechargeTour } from '@/features/tour/useRechargeTour';
import { usePurchaseBarState } from '@/features/catalog/purchaseBarState';
import { useVirtualKeyboardOpen } from '@/hooks/useVirtualKeyboardOpen';
import { cn } from '@/lib/utils';

interface ChatFloatingButtonProps {
  onClick: () => void;
  hideGreeting?: boolean;
}

type GreetingPhase = 'idle' | 'showing' | 'done';

const GREETING_SESSION_KEY = 'refill:rex-greeting-shown:v1';
const GREETING_DELAY_MS = 1500;
const GREETING_DURATION_MS = 5500;

function getTimeBasedGreeting(date = new Date()): string {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return '¡Buen día! 👋';
  if (hour >= 12 && hour < 19) return '¡Buenas tardes! 👋';
  return '¡Buenas noches! 👋';
}

function hasShownGreetingInSession(): boolean {
  try {
    return window.sessionStorage.getItem(GREETING_SESSION_KEY) === '1';
  } catch {
    return false;
  }
}

function markGreetingShownInSession(): void {
  try {
    window.sessionStorage.setItem(GREETING_SESSION_KEY, '1');
  } catch {
    // Ignorar si sessionStorage está bloqueado en navegación privada estricta.
  }
}

/**
 * Botón flotante de Rex IA con saludo inicial una vez por sesión.
 * En móvil se eleva justo encima de `BottomNav`; en escritorio se apoya en el borde inferior.
 */
export function ChatFloatingButton({ onClick, hideGreeting = false }: ChatFloatingButtonProps) {
  const dualConfig = useDualBotConfig();
  const { active: isTutorialActive } = useRechargeTour();
  const purchaseBar = usePurchaseBarState();
  const isKeyboardOpen = useVirtualKeyboardOpen();
  const { pathname } = useLocation();
  const profile = dualConfig.chatbot.enabled ? dualConfig.chatbot : dualConfig.supportBot;
  const isAdminRoute = pathname.startsWith('/admin');

  const [windowSize, setWindowSize] = useState({ width: window.innerWidth, height: window.innerHeight });
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  );
  const [greetingPhase, setGreetingPhase] = useState<GreetingPhase>(() =>
    hasShownGreetingInSession() ? 'done' : 'idle'
  );
  const [greetingText] = useState(() => getTimeBasedGreeting());

  useEffect(() => {
    const handleResize = () => setWindowSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (event: MediaQueryListEvent) => setPrefersReducedMotion(event.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (isAdminRoute || isTutorialActive || hideGreeting || greetingPhase !== 'idle') return;
    if (hasShownGreetingInSession()) {
      setGreetingPhase('done');
      return;
    }

    let hideTimer: number | undefined;
    const showTimer = window.setTimeout(() => {
      markGreetingShownInSession();
      setGreetingPhase('showing');
      hideTimer = window.setTimeout(() => {
        setGreetingPhase('done');
      }, GREETING_DURATION_MS);
    }, GREETING_DELAY_MS);

    return () => {
      window.clearTimeout(showTimer);
      if (hideTimer !== undefined) window.clearTimeout(hideTimer);
    };
  }, [isAdminRoute, isTutorialActive, hideGreeting, greetingPhase]);

  const handleOpenFromGreeting = () => {
    markGreetingShownInSession();
    setGreetingPhase('done');
    onClick();
  };

  const showGreeting = greetingPhase === 'showing' && !isAdminRoute && !isTutorialActive && !hideGreeting;
  const rexAssetSrc = prefersReducedMotion ? '/rex-saludo-static.webp' : '/rex-saludo.webp';
  const mobileBottomStyle: CSSProperties | undefined = purchaseBar.visible
    ? ({ '--rex-mobile-bottom': `${purchaseBar.heightPx + 12}px` } as CSSProperties)
    : undefined;

  return (
    <AnimatePresence mode="wait">
      {showGreeting ? (
        <motion.div
          key="rex-greeting"
          initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: '100%' }}
          animate={prefersReducedMotion ? { opacity: 1 } : { opacity: 1, y: 0 }}
          exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: '100%' }}
          transition={
            prefersReducedMotion
              ? { duration: 0.2 }
              : { type: 'spring', stiffness: 260, damping: 24, mass: 0.9 }
          }
          style={mobileBottomStyle}
          className={cn(
            'pointer-events-none fixed right-2 z-40 flex items-end md:bottom-0 md:right-5',
            purchaseBar.visible
              ? 'max-md:bottom-[var(--rex-mobile-bottom)]'
              : 'bottom-[calc(3.75rem+max(0.5rem,env(safe-area-inset-bottom)))]',
            isKeyboardOpen && 'max-md:hidden'
          )}
        >
          <button
            type="button"
            onClick={handleOpenFromGreeting}
            aria-label={`${greetingText} Abrir ${profile.name}`}
            className="pointer-events-auto group relative flex flex-col items-end bg-transparent p-0 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-offset-2 rounded-2xl"
          >
            {/* Burbuja de saludo */}
            <motion.div
              initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.9, y: 8 }}
              animate={prefersReducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
              transition={{ delay: prefersReducedMotion ? 0 : 0.12, duration: 0.25 }}
              className="relative mb-1 mr-4 flex items-center gap-2 rounded-2xl border border-emerald-500/45 bg-base-800/95 px-3.5 py-2 text-xs font-semibold text-[var(--text-primary)] shadow-xl backdrop-blur-md transition-colors group-hover:bg-base-700 sm:text-sm"
            >
              <span className="relative flex h-2 w-2 shrink-0">
                {!prefersReducedMotion && (
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                )}
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
              </span>
              <span>{greetingText}</span>
              <span
                aria-hidden
                className="absolute -bottom-1.5 right-6 h-3 w-3 rotate-45 border-b border-r border-emerald-500/45 bg-base-800/95 transition-colors group-hover:bg-base-700"
              />
            </motion.div>

            {/* Rex recortado sin fondo anclado al borde inferior */}
            <img
              src={rexAssetSrc}
              alt="Rex IA saludando"
              width={240}
              height={240}
              className={cn(
                'pointer-events-none block h-28 w-28 select-none object-contain object-bottom transition-transform duration-300 sm:h-32 sm:w-32 md:h-40 md:w-40',
                'drop-shadow-[0_8px_16px_rgba(15,23,42,0.34)]',
                !prefersReducedMotion && 'group-hover:scale-[1.03]'
              )}
            />
          </button>
        </motion.div>
      ) : (
        <motion.div
          key="rex-floating-pill"
          drag
          dragMomentum={false}
          initial={{ opacity: 0, scale: 0.92 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.9 }}
          transition={{ duration: 0.2 }}
          // Assuming button is ~60px and rendered near bottom-right, we give constraints relative to initial position.
          dragConstraints={{
            left: -(windowSize.width - 80),
            right: 0,
            top: -Math.max(
              0,
              windowSize.height - (purchaseBar.visible ? purchaseBar.heightPx + 100 : 120)
            ),
            bottom: 0,
          }}
          style={mobileBottomStyle}
          // z-40 allows modals (z-50) and ChatWindow (z-[60]) to cover it, but floats over standard elements.
          // En móvil se eleva por encima de `PurchaseBar` cuando está visible y se oculta con el teclado abierto.
          className={cn(
            'fixed right-4 z-40 flex cursor-grab flex-col items-end gap-2.5 active:cursor-grabbing md:bottom-24 md:right-6',
            purchaseBar.visible
              ? 'max-md:bottom-[var(--rex-mobile-bottom)]'
              : 'bottom-[calc(6rem+env(safe-area-inset-bottom))]',
            (isTutorialActive || isKeyboardOpen) && 'pointer-events-none max-md:hidden',
            isTutorialActive && 'hidden opacity-0'
          )}
        >
          {/* Píldora invitacional */}
          <div className="group pointer-events-none relative flex origin-bottom items-center gap-2 rounded-full border border-emerald-500/40 bg-base-800/95 px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] shadow-lg backdrop-blur-sm transition-all duration-300 hover:-translate-y-0.5 hover:bg-base-700 animate-in fade-in slide-in-from-bottom-4 zoom-in-95">
            <span className="relative flex h-2 w-2">
              {!prefersReducedMotion && (
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
              )}
              <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
            </span>
            Rex IA
            <div className="absolute -bottom-1.5 right-4 h-3 w-3 rotate-45 border-b border-r border-emerald-500/40 bg-base-800/95 backdrop-blur-sm transition-colors group-hover:bg-base-700" />
          </div>

          {/* Botón principal */}
          <button
            type="button"
            onClick={onClick}
            aria-label={`Abrir ${profile.name}`}
            className="flex h-12 w-12 items-center justify-center overflow-hidden rounded-full bg-emerald-600 text-white shadow-lg shadow-black/40 transition-transform duration-300 hover:scale-105 hover:bg-emerald-500 md:h-14 md:w-14"
          >
            {profile.avatarUrl ? (
              <img src={profile.avatarUrl} alt="" className="pointer-events-none h-full w-full object-cover" />
            ) : (
              <MessageCircle className="pointer-events-none h-6 w-6" aria-hidden />
            )}
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}



