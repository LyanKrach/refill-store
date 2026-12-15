/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        // Fondo en capas con tokens CSS para soportar modo oscuro (default) y modo claro opcional.
        base: {
          DEFAULT: 'rgb(var(--rgb-base) / <alpha-value>)',
          900: 'rgb(var(--rgb-base-900) / <alpha-value>)',
          800: 'rgb(var(--rgb-base-800) / <alpha-value>)',
          700: 'rgb(var(--rgb-base-700) / <alpha-value>)',
          600: 'rgb(var(--rgb-base-600) / <alpha-value>)',
          500: 'rgb(var(--rgb-base-500) / <alpha-value>)',
        },
        // Paleta tomada del logotipo: el rojo #F03030 es el color dominante del
        // rótulo y del casco; el azul #3018F0 es el de la cruceta y la boca.
        neon: {
          /** Rojo exacto de la marca. Para superficies y rellenos. */
          red: '#F03030',
          /** Rojo adaptado por tema: legible como texto en oscuro (#FF5A52) y claro (#C81E1E). */
          crimson: 'rgb(var(--rgb-neon-crimson) / <alpha-value>)',
          /** Rojo apagado, para bordes y sombras. */
          ember: '#B01B1B',
          /** Azul del logotipo. Acento secundario. */
          blue: '#3018F0',
          /** Azul adaptado por tema, legible como texto sobre ambos fondos. */
          ice: 'rgb(var(--rgb-neon-ice) / <alpha-value>)',
          lime: '#A3E635',
        },
        brand: {
          DEFAULT: '#F03030',
          soft: '#FF8A80',
        },
        success: '#22C55E',
        warning: '#F59E0B',
        danger: '#EF4444',
      },
      fontFamily: {
        sans: ['Outfit', 'system-ui', '-apple-system', 'Segoe UI', 'sans-serif'],
        display: ['Space Grotesk', 'Outfit', 'system-ui', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      boxShadow: {
        glow: 'var(--shadow-glow)',
        'glow-blue': 'var(--shadow-glow-blue)',
        card: 'var(--shadow-card)',
      },
      backgroundImage: {
        'grid-fade':
          'linear-gradient(to bottom, rgba(240,48,48,0.08), transparent 60%), radial-gradient(circle at 20% 0%, rgba(48,24,240,0.10), transparent 45%)',
        // Degradado principal: rojo de marca a rojo claro. Se mantiene dentro de
        // la misma familia porque mezclar el rojo con el azul del logotipo pasa
        // por magentas turbios en el punto medio.
        'brand-gradient': 'linear-gradient(135deg, #F03030 0%, #FF6A5F 100%)',
        /** Variante roja→azul, sólo para acentos puntuales. */
        'brand-gradient-alt': 'linear-gradient(135deg, #F03030 0%, #3018F0 140%)',
      },
      animation: {
        'fade-in': 'fadeIn 0.35s ease-out',
        'slide-up': 'slideUp 0.35s cubic-bezier(0.16, 1, 0.3, 1)',
        shimmer: 'shimmer 1.6s linear infinite',
        'pulse-glow': 'pulseGlow 2.4s ease-in-out infinite',
        'spin-slow': 'spin 2.4s linear infinite',
        marquee: 'marquee 40s linear infinite',
        float: 'float 7s ease-in-out infinite',
        'gradient-x': 'gradientX 6s ease infinite',
        'border-spin': 'borderSpin 4s linear infinite',
        'scan-line': 'scanLine 3.5s ease-in-out infinite',
        'bounce-in': 'bounceIn 0.45s cubic-bezier(0.34, 1.56, 0.64, 1)',
      },
      keyframes: {
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        slideUp: {
          '0%': { opacity: '0', transform: 'translateY(14px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        shimmer: {
          '0%': { backgroundPosition: '-500px 0' },
          '100%': { backgroundPosition: '500px 0' },
        },
        pulseGlow: {
          '0%, 100%': { opacity: '0.55' },
          '50%': { opacity: '1' },
        },
        // El ticker duplica su contenido, por eso desplaza exactamente la mitad.
        marquee: {
          '0%': { transform: 'translateX(0)' },
          '100%': { transform: 'translateX(-50%)' },
        },
        float: {
          '0%, 100%': { transform: 'translateY(0) scale(1)' },
          '50%': { transform: 'translateY(-18px) scale(1.04)' },
        },
        gradientX: {
          '0%, 100%': { backgroundPosition: '0% 50%' },
          '50%': { backgroundPosition: '100% 50%' },
        },
        borderSpin: {
          '0%': { transform: 'rotate(0deg)' },
          '100%': { transform: 'rotate(360deg)' },
        },
        scanLine: {
          '0%': { transform: 'translateY(-100%)', opacity: '0' },
          '35%': { opacity: '0.7' },
          '100%': { transform: 'translateY(320%)', opacity: '0' },
        },
        bounceIn: {
          '0%': { transform: 'scale(0.9)', opacity: '0' },
          '100%': { transform: 'scale(1)', opacity: '1' },
        },
      },
      screens: {
        xs: '400px',
      },
    },
  },
  plugins: [],
};
