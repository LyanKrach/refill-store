import React from 'react';
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import { FIRM_SPRING, outfit, PALETTE, SAFE_BOUNDS, spaceGrotesk, VIDEO_CONFIG } from '../theme';
import { BrandEmblemMask } from '../components/BrandAssets';

interface CtaSceneProps {
  durationInFrames: number;
}

/**
 * Escena 4 — Cierre / CTA (0:17 – fin):
 * Remate contundente con recargasrefillstore.com + disponibilidad en Web y App.
 */
export const CtaScene: React.FC<CtaSceneProps> = ({ durationInFrames }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const logoSpring = spring({ frame, fps, config: FIRM_SPRING });
  const titleSpring = spring({ frame: Math.max(0, frame - 14), fps, config: FIRM_SPRING });
  const ctaSpring = spring({ frame: Math.max(0, frame - 28), fps, config: FIRM_SPRING });
  const badgesSpring = spring({ frame: Math.max(0, frame - 44), fps, config: FIRM_SPRING });

  const ctaPulse = interpolate(
    Math.sin((Math.max(0, frame - 40) / fps) * Math.PI * 2),
    [-1, 1],
    [1, 1.03],
  );

  // Pequeño respiro visual antes del corte final
  const endFade = interpolate(
    frame,
    [Math.max(0, durationInFrames - 6), durationInFrames],
    [1, 0.92],
    { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' },
  );

  return (
    <AbsoluteFill
      style={{
        backgroundColor: PALETTE.black,
        paddingLeft: SAFE_BOUNDS.paddingX,
        paddingRight: SAFE_BOUNDS.paddingX,
        paddingTop: SAFE_BOUNDS.topSafe,
        paddingBottom: SAFE_BOUNDS.bottomSafe,
        justifyContent: 'center',
        alignItems: 'center',
        opacity: endFade,
      }}
    >
      {/* Líneas geométricas limpias de fondo en rojo sutil */}
      <div
        style={{
          position: 'absolute',
          inset: 44,
          border: `2px solid ${PALETTE.redBorder}`,
          borderRadius: 40,
          pointerEvents: 'none',
        }}
      />

      <div
        style={{
          width: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 42,
        }}
      >
        {/* Emblema oficial monocromático en rojo */}
        <div
          style={{
            opacity: logoSpring,
            transform: `scale(${interpolate(logoSpring, [0, 1], [0.85, 1])})`,
          }}
        >
          <BrandEmblemMask width={210} height={210} color={PALETTE.red} />
        </div>

        {/* Nombre + llamado */}
        <div
          style={{
            textAlign: 'center',
            opacity: titleSpring,
            transform: `translateY(${interpolate(titleSpring, [0, 1], [30, 0])}px)`,
          }}
        >
          <div
            style={{
              fontFamily: spaceGrotesk.fontFamily,
              fontSize: 82,
              fontWeight: 700,
              color: PALETTE.white,
              letterSpacing: '-0.02em',
              lineHeight: 1,
            }}
          >
            {VIDEO_CONFIG.brandName}
          </div>
          <div
            style={{
              fontFamily: outfit.fontFamily,
              fontSize: 38,
              fontWeight: 800,
              color: PALETTE.red,
              letterSpacing: '0.12em',
              marginTop: 18,
            }}
          >
            RECARGA AHORA
          </div>
        </div>

        {/* Dominio protagonista */}
        <div
          style={{
            width: '100%',
            maxWidth: 880,
            padding: '34px 36px',
            borderRadius: 26,
            backgroundColor: PALETTE.red,
            border: `4px solid ${PALETTE.white}`,
            textAlign: 'center',
            opacity: ctaSpring,
            transform: `scale(${interpolate(ctaSpring, [0, 1], [0.92, 1]) * ctaPulse})`,
          }}
        >
          <span
            style={{
              fontFamily: spaceGrotesk.fontFamily,
              fontSize: 48,
              fontWeight: 700,
              color: PALETTE.white,
              letterSpacing: '-0.01em',
              whiteSpace: 'nowrap',
            }}
          >
            {VIDEO_CONFIG.domain}
          </span>
        </div>

        {/* Disponibilidad Web y App */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 20,
            opacity: badgesSpring,
            transform: `translateY(${interpolate(badgesSpring, [0, 1], [20, 0])}px)`,
          }}
        >
          {['EN LA WEB', 'EN LA APP', '24/7'].map((badge) => (
            <div
              key={badge}
              style={{
                padding: '14px 28px',
                borderRadius: 14,
                border: `2px solid ${PALETTE.red}`,
                backgroundColor: PALETTE.black,
                fontFamily: outfit.fontFamily,
                fontSize: 26,
                fontWeight: 800,
                color: PALETTE.white,
                letterSpacing: '0.06em',
              }}
            >
              {badge}
            </div>
          ))}
        </div>
      </div>
    </AbsoluteFill>
  );
};
