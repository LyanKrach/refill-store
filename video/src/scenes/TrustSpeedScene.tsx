import React from 'react';
import {
  AbsoluteFill,
  Img,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import { FIRM_SPRING, outfit, PALETTE, SAFE_BOUNDS, spaceGrotesk } from '../theme';
import { BoltVectorIcon, CheckShieldIcon } from '../components/BrandAssets';

interface TrustSpeedSceneProps {
  durationInFrames: number;
}

const PAYMENT_METHODS = ['PAGO MÓVIL', 'BDV', 'BINANCE PAY'];

/**
 * Escena 3 — Confianza y rapidez (0:11 – 0:17):
 * Flujo real de la app/web junto a los 3 bloques de confianza y verificación.
 */
export const TrustSpeedScene: React.FC<TrustSpeedSceneProps> = ({ durationInFrames }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const headerSpring = spring({ frame, fps, config: FIRM_SPRING });
  const phoneSpring = spring({ frame: Math.max(0, frame - 6), fps, config: FIRM_SPRING });
  const card1Spring = spring({ frame: Math.max(0, frame - 14), fps, config: FIRM_SPRING });
  const card2Spring = spring({ frame: Math.max(0, frame - 52), fps, config: FIRM_SPRING });
  const card3Spring = spring({ frame: Math.max(0, frame - 92), fps, config: FIRM_SPRING });

  const screenSwap = interpolate(frame, [55, 65], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const progressPct = interpolate(frame, [108, 152], [0, 100], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  const isCompleted = progressPct >= 99;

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
        justifyContent: 'center',
        alignItems: 'center',
        opacity: exitOpacity,
      }}
    >
      <div
        style={{
          width: '100%',
          display: 'flex',
          flexDirection: 'column',
          gap: 44,
        }}
      >
        {/* Titular de sección */}
        <div
          style={{
            textAlign: 'center',
            opacity: headerSpring,
            transform: `translateY(${interpolate(headerSpring, [0, 1], [-24, 0])}px)`,
          }}
        >
          <div
            style={{
              fontFamily: outfit.fontFamily,
              fontSize: 26,
              fontWeight: 800,
              color: PALETTE.red,
              letterSpacing: '0.14em',
              marginBottom: 10,
            }}
          >
            COMPRA EN SEGUNDOS
          </div>
          <div
            style={{
              fontFamily: spaceGrotesk.fontFamily,
              fontSize: 64,
              fontWeight: 700,
              color: PALETTE.white,
              lineHeight: 1.05,
              letterSpacing: '-0.02em',
            }}
          >
            RÁPIDO Y <span style={{ color: PALETTE.red }}>SEGURO</span>
          </div>
        </div>

        {/* Layout real: App a la izquierda + 3 pasos a la derecha */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 32,
            width: '100%',
          }}
        >
          {/* Teléfono con captura real de ID + paquetes instantáneos */}
          <div
            style={{
              width: 396,
              backgroundColor: PALETTE.black,
              border: `4px solid ${PALETTE.red}`,
              borderRadius: 36,
              padding: '14px 12px 16px',
              flexShrink: 0,
              opacity: phoneSpring,
              transform: `translateX(${interpolate(phoneSpring, [0, 1], [-50, 0])}px)`,
              boxShadow: `0 20px 50px rgba(255, 0, 0, 0.16)`,
            }}
          >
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
                  fontSize: 15,
                  fontWeight: 800,
                  color: PALETTE.white,
                  backgroundColor: PALETTE.red,
                  padding: '4px 12px',
                  borderRadius: 999,
                  letterSpacing: '0.06em',
                }}
              >
                EN VIVO
              </span>
              <div
                style={{
                  width: 56,
                  height: 8,
                  borderRadius: 99,
                  backgroundColor: PALETTE.whiteFaint,
                }}
              />
              <BoltVectorIcon size={20} color={PALETTE.red} />
            </div>

            <div
              style={{
                position: 'relative',
                width: '100%',
                height: 760,
                borderRadius: 22,
                overflow: 'hidden',
                border: `2px solid ${PALETTE.whiteFaint}`,
                backgroundColor: PALETTE.black,
              }}
            >
              <Img
                src={staticFile('captures/app-game.png')}
                style={{
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                  objectFit: 'cover',
                  objectPosition: 'top center',
                  opacity: 1 - screenSwap,
                }}
              />
              <Img
                src={staticFile('captures/app-packages.png')}
                style={{
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                  objectFit: 'cover',
                  objectPosition: 'top center',
                  opacity: screenSwap,
                }}
              />
            </div>
          </div>

          {/* Columna derecha: 3 pasos clave sin saturación */}
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              gap: 24,
            }}
          >
            {/* Paso 1 */}
            <div
              style={{
                padding: '26px 26px',
                borderRadius: 24,
                border: `3px solid ${PALETTE.whiteFaint}`,
                backgroundColor: PALETTE.whiteSubtle,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                opacity: card1Spring,
                transform: `translateX(${interpolate(card1Spring, [0, 1], [50, 0])}px)`,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
                <span
                  style={{
                    width: 48,
                    height: 48,
                    borderRadius: 12,
                    backgroundColor: PALETTE.red,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontFamily: spaceGrotesk.fontFamily,
                    fontSize: 24,
                    fontWeight: 700,
                    color: PALETTE.white,
                    flexShrink: 0,
                  }}
                >
                  01
                </span>
                <span
                  style={{
                    fontFamily: spaceGrotesk.fontFamily,
                    fontSize: 30,
                    fontWeight: 700,
                    color: PALETTE.white,
                    lineHeight: 1.1,
                  }}
                >
                  ELIGE JUEGO Y TU ID
                </span>
              </div>
              <span
                style={{
                  fontFamily: outfit.fontFamily,
                  fontSize: 21,
                  fontWeight: 600,
                  color: PALETTE.whiteMuted,
                }}
              >
                Free Fire · Blood Strike · Mobile Legends · Robux
              </span>
            </div>

            {/* Paso 2: Métodos de pago */}
            <div
              style={{
                padding: '26px 26px',
                borderRadius: 24,
                border: `3px solid ${PALETTE.red}`,
                backgroundColor: PALETTE.black,
                display: 'flex',
                flexDirection: 'column',
                gap: 16,
                opacity: card2Spring,
                transform: `translateX(${interpolate(card2Spring, [0, 1], [50, 0])}px)`,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
                <span
                  style={{
                    width: 48,
                    height: 48,
                    borderRadius: 12,
                    backgroundColor: PALETTE.red,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontFamily: spaceGrotesk.fontFamily,
                    fontSize: 24,
                    fontWeight: 700,
                    color: PALETTE.white,
                    flexShrink: 0,
                  }}
                >
                  02
                </span>
                <span
                  style={{
                    fontFamily: spaceGrotesk.fontFamily,
                    fontSize: 30,
                    fontWeight: 700,
                    color: PALETTE.white,
                    lineHeight: 1.1,
                  }}
                >
                  PAGOS PRÁCTICOS
                </span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {PAYMENT_METHODS.map((method) => (
                  <div
                    key={method}
                    style={{
                      padding: '12px 16px',
                      borderRadius: 12,
                      border: `2px solid ${PALETTE.white}`,
                      backgroundColor: PALETTE.black,
                      fontFamily: outfit.fontFamily,
                      fontSize: 21,
                      fontWeight: 800,
                      color: PALETTE.white,
                      letterSpacing: '0.04em',
                      textAlign: 'center',
                    }}
                  >
                    {method}
                  </div>
                ))}
              </div>
            </div>

            {/* Paso 3: Verificación al momento */}
            <div
              style={{
                padding: '26px 26px',
                borderRadius: 24,
                border: `3px solid ${isCompleted ? PALETTE.red : PALETTE.white}`,
                backgroundColor: isCompleted ? PALETTE.redSoft : PALETTE.black,
                display: 'flex',
                flexDirection: 'column',
                gap: 16,
                opacity: card3Spring,
                transform: `translateY(${interpolate(card3Spring, [0, 1], [35, 0])}px)`,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                  <div
                    style={{
                      width: 48,
                      height: 48,
                      borderRadius: 12,
                      backgroundColor: PALETTE.white,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    {isCompleted ? (
                      <CheckShieldIcon size={32} color={PALETTE.red} />
                    ) : (
                      <BoltVectorIcon size={28} color={PALETTE.red} />
                    )}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span
                      style={{
                        fontFamily: spaceGrotesk.fontFamily,
                        fontSize: 26,
                        fontWeight: 700,
                        color: PALETTE.white,
                        lineHeight: 1.1,
                      }}
                    >
                      VERIFICACIÓN AL MOMENTO
                    </span>
                    <span
                      style={{
                        fontFamily: outfit.fontFamily,
                        fontSize: 18,
                        fontWeight: 700,
                        color: isCompleted ? PALETTE.white : PALETTE.red,
                      }}
                    >
                      {isCompleted ? 'RECARGA COMPLETADA · 24/7' : 'VALIDANDO REFERENCIA...'}
                    </span>
                  </div>
                </div>
                <span
                  style={{
                    fontFamily: spaceGrotesk.fontFamily,
                    fontSize: 26,
                    fontWeight: 700,
                    color: PALETTE.white,
                  }}
                >
                  {Math.round(progressPct)}%
                </span>
              </div>

              <div
                style={{
                  width: '100%',
                  height: 14,
                  borderRadius: 999,
                  backgroundColor: PALETTE.whiteFaint,
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${progressPct}%`,
                    height: '100%',
                    backgroundColor: PALETTE.red,
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};
