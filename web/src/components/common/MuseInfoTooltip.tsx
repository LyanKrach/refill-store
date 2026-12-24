import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Sparkles, X } from 'lucide-react';
import { cn } from '@/lib/utils';

interface MuseInfoTooltipProps {
  className?: string;
  size?: 'sm' | 'md';
}

interface PopoverCoords {
  top: number;
  left: number;
  placement: 'top' | 'bottom';
}

const POPOVER_WIDTH = 320;
const VIEWPORT_MARGIN = 12;
const HOVER_CLOSE_DELAY_MS = 160;

export function MuseInfoTooltip({ className, size = 'md' }: MuseInfoTooltipProps) {
  const [open, setOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const updatePosition = useCallback(() => {
    if (typeof window === 'undefined') return;
    const mobile = window.innerWidth < 640;
    setIsMobile(mobile);
    if (mobile || !triggerRef.current) {
      setCoords(null);
      return;
    }

    const rect = triggerRef.current.getBoundingClientRect();
    const estimatedHeight = popoverRef.current?.offsetHeight ?? 230;
    const spaceAbove = rect.top - VIEWPORT_MARGIN;
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN;
    const placement: 'top' | 'bottom' =
      spaceBelow >= estimatedHeight || spaceBelow >= spaceAbove ? 'bottom' : 'top';

    const top =
      placement === 'bottom'
        ? Math.min(rect.bottom + 8, window.innerHeight - estimatedHeight - VIEWPORT_MARGIN)
        : Math.max(VIEWPORT_MARGIN, rect.top - estimatedHeight - 8);

    const idealLeft = rect.left + rect.width / 2 - POPOVER_WIDTH / 2;
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(idealLeft, window.innerWidth - POPOVER_WIDTH - VIEWPORT_MARGIN)
    );

    setCoords({ top, left, placement });
  }, []);

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    const onResizeOrScroll = () => updatePosition();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };

    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown, { passive: true });

    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
    };
  }, [open, updatePosition]);

  useEffect(() => clearCloseTimer, []);

  const handleMouseEnter = () => {
    if (window.matchMedia('(hover: hover)').matches) {
      clearCloseTimer();
      setOpen(true);
    }
  };

  const handleMouseLeave = () => {
    if (window.matchMedia('(hover: hover)').matches) {
      clearCloseTimer();
      closeTimerRef.current = window.setTimeout(() => {
        setOpen(false);
      }, HOVER_CLOSE_DELAY_MS);
    }
  };

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    clearCloseTimer();
    setOpen((prev) => !prev);
  };

  const handleClose = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOpen(false);
  };

  const content = (
    <>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Sparkles className="h-4 w-4 shrink-0 text-[#FF0000]" aria-hidden />
          <h4 className="text-sm font-bold text-white">¿Qué es Muse IA?</h4>
        </div>
        <button
          type="button"
          onClick={handleClose}
          aria-label="Cerrar información"
          className="flex h-6 w-6 items-center justify-center rounded-full text-slate-400 transition hover:bg-white/10 hover:text-white"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>

      <p className="text-xs leading-relaxed text-slate-300">
        No es un chat común: es un{' '}
        <strong className="font-semibold text-white">agente de IA autónomo</strong> capaz de hacer
        cosas que ninguna otra IA hace, actuando directamente por ti.
      </p>

      <ul className="mt-2.5 space-y-1.5 border-t border-white/10 pt-2.5 text-xs leading-snug text-slate-300">
        <li className="flex items-start gap-2">
          <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#FF0000]" aria-hidden />
          <span>
            <strong className="font-semibold text-white">Controla redes sociales:</strong> crea y
            publica contenido, ve reels, comenta e interactúa por ti.
          </span>
        </li>
        <li className="flex items-start gap-2">
          <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#FF0000]" aria-hidden />
          <span>
            <strong className="font-semibold text-white">Navega en internet en vivo:</strong> usa tu
            propio navegador o su propio navegador en la nube para completar tareas reales.
          </span>
        </li>
        <li className="flex items-start gap-2">
          <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#FF0000]" aria-hidden />
          <span>
            <strong className="font-semibold text-white">Trabaja en tu PC o teléfono:</strong> puede
            acceder a tus dispositivos y ejecutar tareas completas por ti.
          </span>
        </li>
        <li className="flex items-start gap-2">
          <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#FF0000]" aria-hidden />
          <span>
            <strong className="font-semibold text-white">1B de tokens · Sin VPN:</strong> cuenta
            privada en Venezuela transferida directamente a tu propio correo.
          </span>
        </li>
      </ul>
    </>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label="¿Qué es Muse IA?"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={handleClick}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onFocus={() => {
          clearCloseTimer();
          setOpen(true);
        }}
        onBlur={() => {
          clearCloseTimer();
          closeTimerRef.current = window.setTimeout(() => setOpen(false), HOVER_CLOSE_DELAY_MS);
        }}
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded-full border bg-black/70 font-bold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FF0000]/60',
          size === 'sm' ? 'h-5 w-5 text-[11px]' : 'h-6 w-6 text-xs',
          open
            ? 'border-[#FF0000] text-[#FF0000]'
            : 'border-white/20 text-white hover:border-[#FF0000] hover:text-[#FF0000]',
          className
        )}
      >
        ?
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          isMobile ? (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-[2px]"
              onClick={handleClose}
              role="dialog"
              aria-modal="true"
              aria-label="¿Qué es Muse IA?"
            >
              <div
                ref={popoverRef}
                onClick={(e) => e.stopPropagation()}
                className="max-h-[80vh] w-full max-w-[340px] overflow-y-auto rounded-2xl border border-[#FF0000]/40 bg-[#0B0B0F] p-4 shadow-2xl shadow-black/80"
              >
                {content}
              </div>
            </div>
          ) : (
            <div
              ref={popoverRef}
              role="tooltip"
              onMouseEnter={clearCloseTimer}
              onMouseLeave={handleMouseLeave}
              onClick={(e) => e.stopPropagation()}
              style={{
                position: 'fixed',
                top: coords?.top ?? -9999,
                left: coords?.left ?? -9999,
                width: POPOVER_WIDTH,
                visibility: coords ? 'visible' : 'hidden',
              }}
              className="z-50 rounded-2xl border border-[#FF0000]/40 bg-[#0B0B0F]/95 p-4 shadow-2xl shadow-black/80 backdrop-blur-md"
            >
              {content}
            </div>
          ),
          document.body
        )}
    </>
  );
}
