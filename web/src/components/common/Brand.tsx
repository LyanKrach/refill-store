/**
 * Piezas de marca.
 *
 * El emblema y el rótulo se generan desde el arte de `assets-src/` con
 * `npm run brand`, y llegan con canal alfa real: se pintan directamente sobre
 * cualquier superficie sin recortes ni modos de mezcla.
 *
 * El halo se pinta con un pseudo-hermano difuminado detrás del emblema. Es un
 * `<span>` aparte y no un `filter: drop-shadow` sobre la imagen porque el
 * drop-shadow sigue el contorno exacto del trazo neón —que es fino— y produce
 * un resplandor sucio en vez de un halo suave.
 */
import { cn } from '@/lib/utils';

interface BrandMarkProps {
  /** Lado del cuadrado en píxeles. */
  size?: number;
  className?: string;
  glow?: boolean;
}

export function BrandMark({ size = 36, className, glow = true }: BrandMarkProps) {
  // El emblema tiene trazos finos: por debajo de ~48 px conviene servir el
  // archivo pequeño, y por encima el de 256 para que no se pixele.
  const asset = size <= 48 ? 128 : size <= 160 ? 256 : 512;

  return (
    <span
      className={cn('relative inline-flex shrink-0 items-center justify-center', className)}
      style={{ width: size, height: size }}
    >
      {glow && (
        <span
          className="pointer-events-none absolute inset-1 rounded-full bg-neon-red/35 blur-lg"
          aria-hidden
        />
      )}
      <picture>
        <source srcSet={`/brand/emblem-${asset}.webp`} type="image/webp" />
        <img
          src={`/brand/emblem-${asset}.png`}
          alt=""
          width={size}
          height={size}
          className="relative h-full w-full object-contain"
          loading="eager"
          decoding="async"
        />
      </picture>
    </span>
  );
}

interface BrandLockupProps {
  /** Ancho en píxeles. */
  width?: number;
  className?: string;
}

/** Emblema + rótulo «REFILL STORE», en vertical. */
export function BrandLockup({ width = 200, className }: BrandLockupProps) {
  return (
    <span className={cn('relative inline-block', className)} style={{ width }}>
      <picture>
        <source
          srcSet="/brand/wordmark-320.webp 320w, /brand/wordmark-640.webp 640w"
          sizes={`${width}px`}
          type="image/webp"
        />
        <img
          src="/brand/wordmark-320.png"
          srcSet="/brand/wordmark-320.png 320w, /brand/wordmark-640.png 640w"
          sizes={`${width}px`}
          alt="Refill Store"
          className="block h-auto w-full"
          loading="lazy"
          decoding="async"
        />
      </picture>
    </span>
  );
}

/**
 * Arte de fondo del hero: el banner completo de la marca.
 *
 * Dos decisiones de encuadre:
 *
 *  - `object-top` recorta la franja inferior, donde el arte lleva rotulado
 *    «REFILL STORE». Sin ese recorte el nombre aparecería dos veces en la misma
 *    pantalla —una en la cabecera y otra detrás del titular—.
 *  - El eje horizontal se fija en 62 %, que es donde queda el personaje. En
 *    escritorio da igual (el ancho manda y se ve la imagen completa), pero en
 *    móvil, donde el alto manda y sobra ancho, es lo que evita que el recorte
 *    se coma la cara.
 */
export function HeroArt({ className }: { className?: string }) {
  return (
    <div
      className={cn('pointer-events-none absolute inset-0 overflow-hidden', className)}
      aria-hidden
    >
      <picture>
        <source
          srcSet="/brand/hero-800.webp 800w, /brand/hero-1200.webp 1200w, /brand/hero-1920.webp 1920w"
          sizes="100vw"
          type="image/webp"
        />
        <img
          src="/brand/hero-1600.jpg"
          alt=""
          className="h-full w-full object-cover object-[62%_top] opacity-70 sm:opacity-95"
          loading="eager"
          decoding="async"
          fetchPriority="high"
        />
      </picture>

      {/* Velo lateral: da contraste al titular sin apagar al personaje. */}
      <div className="absolute inset-0 bg-gradient-to-r from-base via-base/80 to-base/10 sm:via-base/55 sm:to-transparent" />
      {/* Difuminado inferior: remata el recorte y funde el arte con la página. */}
      <div className="absolute inset-x-0 bottom-0 h-48 bg-gradient-to-t from-base via-base/80 to-transparent" />
    </div>
  );
}

/**
 * Marca de agua vectorial para el hero en Modo Claro.
 * Mantiene el icono de audífonos gamer y líneas de circuito en trazos limpios
 * sobre fondo blanco/coral sin manchas oscuras.
 */
export function HeroArtLight({ className }: { className?: string }) {
  return (
    <div
      className={cn('pointer-events-none absolute inset-0 overflow-hidden', className)}
      aria-hidden
    >
      {/* Patrón de cuadrícula sutil en el lado derecho */}
      <svg
        className="absolute inset-0 h-full w-full opacity-[0.45]"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          <pattern id="hero-light-grid" width="44" height="44" patternUnits="userSpaceOnUse">
            <path
              d="M 44 0 L 0 0 0 44"
              fill="none"
              stroke="rgba(15, 23, 42, 0.045)"
              strokeWidth="1"
            />
          </pattern>
          <radialGradient id="hero-light-grid-fade" cx="78%" cy="45%" r="55%">
            <stop offset="0%" stopColor="white" stopOpacity="1" />
            <stop offset="100%" stopColor="white" stopOpacity="0" />
          </radialGradient>
          <mask id="hero-light-grid-mask">
            <rect width="100%" height="100%" fill="url(#hero-light-grid-fade)" />
          </mask>
        </defs>
        <rect
          width="100%"
          height="100%"
          fill="url(#hero-light-grid)"
          mask="url(#hero-light-grid-mask)"
        />
      </svg>

      {/* Halo coral suave detrás del emblema vectorial */}
      <div className="absolute -right-12 top-1/2 h-80 w-80 -translate-y-1/2 rounded-full bg-[#F03030]/[0.08] blur-3xl sm:right-6 sm:h-[420px] sm:w-[420px]" />

      {/* Ilustración vectorial de audífonos gamer + circuito en trazos limpios */}
      <svg
        viewBox="0 0 460 360"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="absolute -right-10 top-1/2 h-[290px] w-[370px] -translate-y-1/2 opacity-[0.14] sm:right-4 sm:h-[360px] sm:w-[460px] sm:opacity-[0.16]"
      >
        {/* Líneas de circuito */}
        <g stroke="#0F172A" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" opacity="0.55">
          <path d="M24 96 H94 L118 72 H148" />
          <circle cx="24" cy="96" r="3.5" fill="#F03030" stroke="none" />
          <path d="M36 254 H102 L126 278 H168" />
          <circle cx="36" cy="254" r="3.5" fill="#0F172A" stroke="none" />
          <path d="M342 74 H396 L422 48" />
          <circle cx="422" cy="48" r="3.5" fill="#F03030" stroke="none" />
          <path d="M352 246 H408 L434 272" />
          <circle cx="434" cy="272" r="3.5" fill="#0F172A" stroke="none" />
        </g>

        {/* Arco de diadema */}
        <path
          d="M126 196 V152 C126 92 175 44 235 44 C295 44 344 92 344 152 V196"
          stroke="#F03030"
          strokeWidth="12"
          strokeLinecap="round"
        />
        <path
          d="M144 188 V152 C144 102 185 62 235 62 C285 62 326 102 326 152 V188"
          stroke="#0F172A"
          strokeWidth="3"
          strokeDasharray="8 8"
          strokeLinecap="round"
          opacity="0.5"
        />

        {/* Auricular izquierdo */}
        <rect
          x="98"
          y="164"
          width="38"
          height="84"
          rx="18"
          stroke="#F03030"
          strokeWidth="8"
          fill="rgba(240, 48, 48, 0.08)"
        />
        <rect x="86" y="184" width="12" height="44" rx="6" fill="#0F172A" opacity="0.65" />

        {/* Auricular derecho */}
        <rect
          x="334"
          y="164"
          width="38"
          height="84"
          rx="18"
          stroke="#F03030"
          strokeWidth="8"
          fill="rgba(240, 48, 48, 0.08)"
        />
        <rect x="372" y="184" width="12" height="44" rx="6" fill="#0F172A" opacity="0.65" />

        {/* Micrófono */}
        <path
          d="M348 248 C342 288 308 306 264 306"
          stroke="#F03030"
          strokeWidth="7"
          strokeLinecap="round"
        />
        <rect x="242" y="297" width="26" height="18" rx="9" fill="#0F172A" opacity="0.7" />

        {/* Lentes gamer */}
        <rect
          x="156"
          y="132"
          width="68"
          height="52"
          rx="14"
          stroke="#0F172A"
          strokeWidth="6"
        />
        <rect
          x="246"
          y="132"
          width="68"
          height="52"
          rx="14"
          stroke="#0F172A"
          strokeWidth="6"
        />
        <path d="M224 154 H246" stroke="#0F172A" strokeWidth="6" strokeLinecap="round" />

        {/* Cruceta D-pad izquierda */}
        <path
          d="M190 144 V172 M176 158 H204"
          stroke="#F03030"
          strokeWidth="6"
          strokeLinecap="round"
        />

        {/* Botones derecha */}
        <circle cx="280" cy="146" r="4.5" fill="#F03030" />
        <circle cx="280" cy="170" r="4.5" fill="#0F172A" opacity="0.75" />
        <circle cx="268" cy="158" r="4.5" fill="#0F172A" opacity="0.75" />
        <circle cx="292" cy="158" r="4.5" fill="#F03030" />

        {/* Línea de boca */}
        <rect x="212" y="220" width="46" height="9" rx="4.5" fill="#0F172A" opacity="0.65" />
      </svg>
    </div>
  );
}
