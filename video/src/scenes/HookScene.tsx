import React from 'react';
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import { FIRM_SPRING, outfit, PALETTE, SAFE_BOUNDS, spaceGrotesk } from '../theme';
import { CoinVectorIcon, DiamondVectorIcon } from '../components/BrandAssets';

interface HookSceneProps {
  durationInFrames: number;
}

/**
 * Escena 1 — Gancho (0:00 – 0:04):
 * Problema de quedarse sin saldo/monedas/diamantes en medio de la partida.
 */
export const HookScene: React.FC<HookSceneProps> = ({ durationInFrames }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const alertSpring = spring({ frame, fps, config: FIRM_SPRING });
  const titleSpring = spring({ frame: Math.max(0, frame - 24), fps, config: FIRM_SPRING });
  const subSpring = spring({ frame: Math.max(0, frame - 66), fps, config: FIRM_SPRING });

  // Parpadeo limpio de alerta sin rebotes baratos
  const pulse = Math.sin((frame / fps) * Math.PI * 4) > 0 ? 1 : 0.35;

  // Sacudida breve y controlada al inicio del impacto
  const shakeX =
    frame < 18
      ? Math.sin(frame * 2.2) * interpolate(frame, [0, 18], [14, 0], { extrapolateRight: 'clamp' })
      : 0;

  // Transición de barrido rojo al final de la escena
  const wipeStart = Math.max(0, durationInFrames - 12);
  const wipeProgress = interpolate(frame, [wipeStart, durationInFrames], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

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
      }}
    >
      {/* Marco de tensión rojo */}
      <div
        style={{
          position: 'absolute',
          inset: 36,
          border: `3px solid ${PALETTE.red}`,
          borderRadius: 36,
          opacity: interpolate(alertSpring, [0, 1], [0, 0.45]),
          pointerEvents: 'none',
        }}
      />

      <div
        style={{
          width: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 44,
          transform: `translateX(${shakeX}px)`,
        }}
      >
        {/* Indicador superior de alerta */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 16,
            padding: '14px 28px',
            borderRadius: 999,
            border: `2px solid ${PALETTE.red}`,
            backgroundColor: PALETTE.redSoft,
            opacity: alertSpring,
            transform: `translateY(${interpolate(alertSpring, [0, 1], [-24, 0])}px)`,
          }}
        >
          <span
            style={{
              width: 16,
              height: 16,
              borderRadius: 99,
              backgroundColor: PALETTE.red,
              opacity: pulse,
            }}
          />
          <span
            style={{
              fontFamily: outfit.fontFamily,
              fontSize: 28,
              fontWeight: 800,
              color: PALETTE.white,
              letterSpacing: '0.12em',
            }}
          >
            ALERTA EN PARTIDA
          </span>
        </div>

        {/* Bloque visual de Saldo en 0 */}
        <div
          style={{
            width: '100%',
            maxWidth: 820,
            padding: '44px 36px',
            borderRadius: 32,
            border: `4px solid ${PALETTE.red}`,
            backgroundColor: PALETTE.black,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 24,
            opacity: alertSpring,
            transform: `scale(${interpolate(alertSpring, [0, 1], [0.92, 1])})`,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 36 }}>
            <DiamondVectorIcon size={96} color={PALETTE.white} accent={PALETTE.red} broken />
            <CoinVectorIcon size={96} color={PALETTE.white} accent={PALETTE.red} />
          </div>

          <div
            style={{
              fontFamily: spaceGrotesk.fontFamily,
              fontSize: 82,
              fontWeight: 700,
              color: PALETTE.red,
              letterSpacing: '-0.02em',
              lineHeight: 1,
            }}
          >
            SALDO: 0
          </div>
        </div>

        {/* Titular principal */}
        <div
          style={{
            textAlign: 'center',
            opacity: titleSpring,
            transform: `translateY(${interpolate(titleSpring, [0, 1], [40, 0])}px)`,
          }}
        >
          <div
            style={{
              fontFamily: spaceGrotesk.fontFamily,
              fontSize: 82,
              fontWeight: 700,
              color: PALETTE.white,
              lineHeight: 1.04,
              letterSpacing: '-0.03em',
            }}
          >
            ¿SIN DIAMANTES
          </div>
          <div
            style={{
              fontFamily: spaceGrotesk.fontFamily,
              fontSize: 82,
              fontWeight: 700,
              color: PALETTE.red,
              lineHeight: 1.04,
              letterSpacing: '-0.03em',
              marginTop: 8,
            }}
          >
            EN PLENA PARTIDA?
          </div>
        </div>

        {/* Remate inferior */}
        <div
          style={{
            padding: '20px 42px',
            borderRadius: 18,
            border: `3px solid ${PALETTE.white}`,
            backgroundColor: PALETTE.black,
            opacity: subSpring,
            transform: `translateY(${interpolate(subSpring, [0, 1], [28, 0])}px)`,
          }}
        >
          <span
            style={{
              fontFamily: outfit.fontFamily,
              fontSize: 36,
              fontWeight: 800,
              color: PALETTE.white,
              letterSpacing: '0.08em',
            }}
          >
            NO CORTES LA RACHA
          </span>
        </div>
      </div>

      {/* Wipe rojo limpio de salida */}
      {wipeProgress > 0 && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            height: `${wipeProgress * 100}%`,
            backgroundColor: PALETTE.red,
          }}
        />
      )}
    </AbsoluteFill>
  );
};
