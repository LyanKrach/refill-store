import React from 'react';
import { Img, interpolate, spring, staticFile, useVideoConfig } from 'remotion';
import { FIRM_SPRING, outfit, PALETTE, spaceGrotesk, VIDEO_CONFIG } from '../theme';
import { BoltVectorIcon } from './BrandAssets';

interface DeviceMockupsProps {
  localFrame: number;
}

/**
 * Muestra simultánea de capturas reales de `https://recargasrefillstore.com`
 * en versión Web (navegador) y App móvil dentro de marcos en #000000 / #FF0000 / #FFFFFF.
 */
export const DeviceMockups: React.FC<DeviceMockupsProps> = ({ localFrame }) => {
  const { fps } = useVideoConfig();

  const browserSpring = spring({
    frame: localFrame,
    fps,
    config: FIRM_SPRING,
  });

  const phoneSpring = spring({
    frame: Math.max(0, localFrame - 12),
    fps,
    config: FIRM_SPRING,
  });

  // Transición limpia dentro de la web: Home real -> Catálogo real de juegos
  const webTransition = interpolate(localFrame, [68, 78], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  // Transición limpia dentro de la app: Home móvil real -> Selector de juego/ID real
  const appTransition = interpolate(localFrame, [88, 98], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const browserY = interpolate(browserSpring, [0, 1], [60, 0]);
  const phoneY = interpolate(phoneSpring, [0, 1], [90, 0]);

  return (
    <div
      style={{
        position: 'relative',
        width: 936,
        height: 920,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
      }}
    >
      {/* Ventana de Navegador Web con captura real */}
      <div
        style={{
          width: 840,
          backgroundColor: PALETTE.black,
          border: `3px solid ${PALETTE.white}`,
          borderRadius: 24,
          overflow: 'hidden',
          transform: `translateY(${browserY}px)`,
          opacity: browserSpring,
          boxShadow: `0 24px 60px rgba(255, 0, 0, 0.2)`,
        }}
      >
        {/* Barra superior del navegador */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '16px 22px',
            borderBottom: `2px solid ${PALETTE.whiteFaint}`,
            backgroundColor: PALETTE.black,
          }}
        >
          <div style={{ display: 'flex', gap: 10 }}>
            <span style={{ width: 12, height: 12, borderRadius: 99, backgroundColor: PALETTE.red }} />
            <span style={{ width: 12, height: 12, borderRadius: 99, backgroundColor: PALETTE.whiteFaint }} />
            <span style={{ width: 12, height: 12, borderRadius: 99, backgroundColor: PALETTE.whiteFaint }} />
          </div>
          <div
            style={{
              padding: '7px 22px',
              borderRadius: 999,
              border: `2px solid ${PALETTE.red}`,
              backgroundColor: PALETTE.redSoft,
              fontFamily: spaceGrotesk.fontFamily,
              fontSize: 21,
              fontWeight: 700,
              color: PALETTE.white,
              letterSpacing: '0.01em',
            }}
          >
            {VIDEO_CONFIG.domain}
          </div>
          <div
            style={{
              fontFamily: outfit.fontFamily,
              fontSize: 18,
              fontWeight: 800,
              color: PALETTE.red,
              letterSpacing: '0.08em',
            }}
          >
            WEB
          </div>
        </div>

        {/* Viewport real 1280x820 escalado a 840x538 */}
        <div
          style={{
            position: 'relative',
            width: '100%',
            height: 538,
            backgroundColor: PALETTE.black,
            overflow: 'hidden',
          }}
        >
          <Img
            src={staticFile('captures/web-home.png')}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              objectPosition: 'top center',
              opacity: 1 - webTransition,
            }}
          />
          <Img
            src={staticFile('captures/web-catalog.png')}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              objectPosition: 'top center',
              opacity: webTransition,
            }}
          />
        </div>
      </div>

      {/* Teléfono / App real en esquina inferior derecha */}
      <div
        style={{
          position: 'absolute',
          right: 0,
          bottom: 0,
          width: 344,
          backgroundColor: PALETTE.black,
          border: `4px solid ${PALETTE.red}`,
          borderRadius: 36,
          padding: '14px 12px 16px',
          transform: `translateY(${phoneY}px)`,
          opacity: phoneSpring,
          boxShadow: `0 28px 70px ${PALETTE.black}, 0 0 0 2px ${PALETTE.black}`,
        }}
      >
        {/* Cabecera del teléfono */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 6px 10px',
          }}
        >
          <span
            style={{
              fontFamily: outfit.fontFamily,
              fontSize: 16,
              fontWeight: 800,
              color: PALETTE.white,
              backgroundColor: PALETTE.red,
              padding: '4px 12px',
              borderRadius: 999,
              letterSpacing: '0.08em',
            }}
          >
            APP MÓVIL
          </span>
          <div
            style={{
              width: 60,
              height: 8,
              borderRadius: 99,
              backgroundColor: PALETTE.whiteFaint,
            }}
          />
          <BoltVectorIcon size={22} color={PALETTE.red} />
        </div>

        {/* Pantalla real móvil 412x860 escalada a 312x651 */}
        <div
          style={{
            position: 'relative',
            width: '100%',
            height: 640,
            borderRadius: 22,
            overflow: 'hidden',
            border: `2px solid ${PALETTE.whiteFaint}`,
            backgroundColor: PALETTE.black,
          }}
        >
          <Img
            src={staticFile('captures/app-home.png')}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              objectPosition: 'top center',
              opacity: 1 - appTransition,
            }}
          />
          <Img
            src={staticFile('captures/app-game.png')}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              objectPosition: 'top center',
              opacity: appTransition,
            }}
          />
        </div>
      </div>
    </div>
  );
};
