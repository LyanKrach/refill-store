import React from 'react';
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import { FIRM_SPRING, outfit, PALETTE, SAFE_BOUNDS, spaceGrotesk, VIDEO_CONFIG } from '../theme';
import { BrandEmblemMask } from '../components/BrandAssets';
import { DeviceMockups } from '../components/DeviceMockups';

interface SolutionSceneProps {
  durationInFrames: number;
}

/**
 * Escena 2 — Solución Web + App (0:04 – 0:11):
 * Presenta a Refill Store 24/7 en recargasrefillstore.com y en la app.
 */
export const SolutionScene: React.FC<SolutionSceneProps> = ({ durationInFrames }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  // Cortina roja inicial que revela la escena
  const revealProgress = interpolate(frame, [0, 12], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const headerSpring = spring({
    frame: Math.max(0, frame - 6),
    fps,
    config: FIRM_SPRING,
  });

  const footerSpring = spring({
    frame: Math.max(0, frame - 48),
    fps,
    config: FIRM_SPRING,
  });

  const exitOpacity = interpolate(
    frame,
    [Math.max(0, durationInFrames - 10), durationInFrames],
    [1, 0],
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
        justifyContent: 'space-between',
        alignItems: 'center',
        opacity: exitOpacity,
      }}
    >
      {/* Cabecera de marca + propuesta */}
      <div
        style={{
          width: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 22,
          opacity: headerSpring,
          transform: `translateY(${interpolate(headerSpring, [0, 1], [-30, 0])}px)`,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 28,
          }}
        >
          <BrandEmblemMask width={148} height={148} color={PALETTE.red} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <span
              style={{
                alignSelf: 'flex-start',
                padding: '6px 16px',
                borderRadius: 999,
                backgroundColor: PALETTE.red,
                fontFamily: outfit.fontFamily,
                fontSize: 22,
                fontWeight: 800,
                color: PALETTE.white,
                letterSpacing: '0.08em',
              }}
            >
              RECARGAS 24/7
            </span>
            <div
              style={{
                fontFamily: spaceGrotesk.fontFamily,
                fontSize: 54,
                fontWeight: 700,
                color: PALETTE.white,
                lineHeight: 1.02,
                letterSpacing: '-0.02em',
              }}
            >
              {VIDEO_CONFIG.brandName}
            </div>
            <div
              style={{
                fontFamily: outfit.fontFamily,
                fontSize: 28,
                fontWeight: 700,
                color: PALETTE.whiteMuted,
              }}
            >
              EN LA <span style={{ color: PALETTE.red }}>WEB</span> Y EN LA{' '}
              <span style={{ color: PALETTE.red }}>APP</span>
            </div>
          </div>
        </div>
      </div>

      {/* Mockups sincronizados de Web + App */}
      <div style={{ display: 'flex', justifyContent: 'center', width: '100%' }}>
        <DeviceMockups localFrame={Math.max(0, frame - 24)} />
      </div>

      {/* Franja inferior de alto contraste */}
      <div
        style={{
          width: '100%',
          padding: '22px 28px',
          borderRadius: 20,
          border: `2px solid ${PALETTE.red}`,
          backgroundColor: PALETTE.black,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-around',
          opacity: footerSpring,
          transform: `translateY(${interpolate(footerSpring, [0, 1], [28, 0])}px)`,
        }}
      >
        {['NAVEGADOR WEB', 'APP MÓVIL', 'DISPONIBLE 24/7'].map((item, idx) => (
          <React.Fragment key={item}>
            <span
              style={{
                fontFamily: outfit.fontFamily,
                fontSize: 24,
                fontWeight: 800,
                color: PALETTE.white,
                letterSpacing: '0.05em',
              }}
            >
              {item}
            </span>
            {idx < 2 && (
              <span style={{ width: 8, height: 8, borderRadius: 99, backgroundColor: PALETTE.red }} />
            )}
          </React.Fragment>
        ))}
      </div>

      {/* Cortina roja saliente de entrada */}
      {revealProgress > 0 && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: 0,
            height: `${revealProgress * 100}%`,
            backgroundColor: PALETTE.red,
          }}
        />
      )}
    </AbsoluteFill>
  );
};
