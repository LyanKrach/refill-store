import {
  AbsoluteFill,
  Audio,
  Img,
  Sequence,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import { Background } from './components/Background';
import { PhoneFrame } from './components/PhoneFrame';
import { ScreenStage } from './components/ScreenStage';
import { colors, fonts, layout } from './theme';

const CTA_START = 688;

type SceneData = {
  from: number;
  duration: number;
  kicker: string;
  title: [string, string];
  label: string;
  subtitle: string;
  chips?: string[];
};

const SCENES: SceneData[] = [
  {
    from: 0,
    duration: 120,
    kicker: 'ENTREGA AUTOMÁTICA 24/7',
    title: ['Recarga tus juegos', 'en segundos'],
    label: 'BENEFICIOS',
    subtitle: '',
    chips: ['Menos de 5 min', 'Pago verificado', 'Sube de nivel'],
  },
  {
    from: 120,
    duration: 161,
    kicker: 'CATÁLOGO DE JUEGOS',
    title: ['Elige tu juego', 'y tu paquete'],
    label: 'CATÁLOGO',
    subtitle: 'FREE FIRE · BLOOD STRIKE · ROBLOX · MOBILE LEGENDS',
  },
  {
    from: 281,
    duration: 105,
    kicker: 'VERIFICACIÓN REAL',
    title: ['ID verificado', 'al instante'],
    label: 'VERIFICACIÓN',
    subtitle: 'JUGADOR VERIFICADO · CONTINUAR',
  },
  {
    from: 386,
    duration: 224,
    kicker: 'PAGOS SEGUROS',
    title: ['Paga como', 'quieras'],
    label: 'MÉTODOS DE PAGO',
    subtitle: 'PAGO MÓVIL · TRANSFERENCIA · BINANCE PAY · REFILLCOINS',
  },
  {
    from: 610,
    duration: 78,
    kicker: 'ENTREGA INMEDIATA',
    title: ['Recarga', 'entregada'],
    label: 'COMPLETADO',
    subtitle: '110 DIAMANTES · FREE FIRE LATAM',
  },
];

const ClockIcon: React.FC = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
    <circle cx="12" cy="12" r="9" stroke={colors.accent} strokeWidth="1.8" />
    <path d="M12 7.5V12l3.2 2" stroke={colors.accent} strokeWidth="1.8" strokeLinecap="round" />
  </svg>
);

const ShieldIcon: React.FC = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
    <path
      d="M12 3.5 5 6.4v5.2c0 4.3 2.9 7.6 7 8.9 4.1-1.3 7-4.6 7-8.9V6.4L12 3.5Z"
      stroke={colors.accent}
      strokeWidth="1.8"
      strokeLinejoin="round"
    />
    <path d="m9 12 2.2 2.2L15.5 10" stroke={colors.accent} strokeWidth="1.8" strokeLinecap="round" />
  </svg>
);

const SparkIcon: React.FC = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
    <path
      d="M12 3.5c.6 4 2.4 5.8 6.4 6.4-4 .6-5.8 2.4-6.4 6.4-.6-4-2.4-5.8-6.4-6.4 4-.6 5.8-2.4 6.4-6.4Z"
      stroke={colors.accent}
      strokeWidth="1.7"
      strokeLinejoin="round"
    />
    <path d="M17.5 15.5c.3 1.6 1 2.3 2.6 2.6-1.6.3-2.3 1-2.6 2.6-.3-1.6-1-2.3-2.6-2.6 1.6-.3 2.3-1 2.6-2.6Z" fill={colors.accent} />
  </svg>
);

const CHIP_ICONS = [ClockIcon, ShieldIcon, SparkIcon];

const BrandBar: React.FC = () => (
  <div
    style={{
      position: 'absolute',
      top: 50,
      left: 64,
      right: 64,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      zIndex: 20,
    }}
  >
    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
      <div
        style={{
          width: 8,
          height: 8,
          borderRadius: '50%',
          backgroundColor: colors.accent,
          boxShadow: '0 0 12px rgba(255,0,0,0.9)',
        }}
      />
      <span
        style={{
          fontFamily: fonts.body,
          fontSize: 16,
          fontWeight: 600,
          letterSpacing: 5,
          color: 'rgba(255,255,255,0.52)',
        }}
      >
        REFILL STORE
      </span>
    </div>
    <span
      style={{
        fontFamily: fonts.display,
        fontSize: 17,
        fontWeight: 600,
        letterSpacing: 3,
        color: 'rgba(255,255,255,0.42)',
      }}
    >
      WEB · APP · 24/7
    </span>
  </div>
);

const SceneHeader: React.FC<{ scene: SceneData }> = ({ scene }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const enter = spring({
    frame,
    fps,
    config: { damping: 200, mass: 0.8, stiffness: 120 },
    durationInFrames: 18,
  });
  const exit = interpolate(frame, [scene.duration - 8, scene.duration], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const fade = Math.min(enter, exit);
  const lift = (1 - enter) * 30 + (1 - exit) * -18;

  return (
    <div
      style={{
        position: 'absolute',
        top: 96,
        left: 0,
        width: layout.width,
        opacity: fade,
        transform: `translateY(${lift}px)`,
        textAlign: 'center',
        zIndex: 15,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 12,
          marginBottom: 16,
        }}
      >
        <div
          style={{
            width: 26,
            height: 2,
            backgroundColor: 'rgba(255,0,0,0.85)',
            transform: `scaleX(${enter})`,
          }}
        />
        <span
          style={{
            fontFamily: fonts.body,
            fontSize: 18,
            fontWeight: 600,
            letterSpacing: 6,
            color: 'rgba(255,255,255,0.58)',
          }}
        >
          {scene.kicker}
        </span>
        <div
          style={{
            width: 26,
            height: 2,
            backgroundColor: 'rgba(255,0,0,0.85)',
            transform: `scaleX(${enter})`,
          }}
        />
      </div>

      {scene.title.map((line, index) => {
        const lineIn = spring({
          frame: Math.max(0, frame - index * 4),
          fps,
          config: { damping: 200, mass: 0.75, stiffness: 110 },
          durationInFrames: 20,
        });
        return (
          <div
            key={line}
            style={{
              fontFamily: fonts.display,
              fontSize: 66,
              fontWeight: 700,
              lineHeight: 0.98,
              letterSpacing: -1.6,
              color: colors.white,
              textTransform: 'uppercase',
              opacity: lineIn,
              transform: `translateY(${(1 - lineIn) * 26}px)`,
            }}
          >
            {line}
          </div>
        );
      })}

      <div
        style={{
          width: 86,
          height: 3,
          margin: '20px auto 0',
          backgroundColor: colors.accent,
          boxShadow: '0 0 18px rgba(255,0,0,0.8)',
          transform: `scaleX(${enter})`,
        }}
      />
    </div>
  );
};

const SceneFooter: React.FC<{ scene: SceneData }> = ({ scene }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const enter = spring({
    frame,
    fps,
    config: { damping: 200, mass: 0.8, stiffness: 120 },
    durationInFrames: 20,
  });
  const exit = interpolate(frame, [scene.duration - 8, scene.duration], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const fade = Math.min(enter, exit);

  return (
    <div
      style={{
        position: 'absolute',
        top: 1580,
        left: 0,
        width: layout.width,
        opacity: fade,
        textAlign: 'center',
        zIndex: 15,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          marginBottom: 14,
        }}
      >
        <div style={{ width: 7, height: 7, borderRadius: '50%', backgroundColor: colors.accent }} />
        <span
          style={{
            fontFamily: fonts.body,
            fontSize: 17,
            fontWeight: 600,
            letterSpacing: 5,
            color: 'rgba(255,255,255,0.5)',
          }}
        >
          {scene.label}
        </span>
      </div>

      {scene.chips ? (
        <div style={{ display: 'flex', justifyContent: 'center', gap: 10, padding: '0 70px' }}>
          {scene.chips.map((chip, index) => {
            const Icon = CHIP_ICONS[index] ?? ClockIcon;
            const chipIn = spring({
              frame: Math.max(0, frame - 8 - index * 5),
              fps,
              config: { damping: 200, mass: 0.7, stiffness: 130 },
              durationInFrames: 18,
            });
            return (
              <div
                key={chip}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 9,
                  padding: '15px 20px',
                  borderRadius: 999,
                  border: '1px solid rgba(255,0,0,0.55)',
                  backgroundColor: 'rgba(255,0,0,0.08)',
                  opacity: chipIn,
                  transform: `translateY(${(1 - chipIn) * 18}px)`,
                }}
              >
                <Icon />
                <span
                  style={{
                    fontFamily: fonts.body,
                    fontSize: 20,
                    fontWeight: 500,
                    letterSpacing: 0.4,
                    color: 'rgba(255,255,255,0.92)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {chip}
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        <div
          style={{
            fontFamily: fonts.body,
            fontSize: 23,
            fontWeight: 400,
            letterSpacing: 1.6,
            color: 'rgba(255,255,255,0.62)',
            padding: '0 54px',
          }}
        >
          {scene.subtitle}
        </div>
      )}
    </div>
  );
};

const ProgressBar: React.FC = () => {
  const frame = useCurrentFrame();

  let active = 0;
  for (let i = 0; i < SCENES.length; i += 1) {
    if (frame >= SCENES[i].from) {
      active = i;
    }
  }
  const scene = SCENES[active];
  const localProgress = interpolate(frame, [scene.from, scene.from + scene.duration], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const opacity = interpolate(frame, [CTA_START - 4, CTA_START + 8], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  return (
    <div
      style={{
        position: 'absolute',
        bottom: 70,
        left: 0,
        width: layout.width,
        display: 'flex',
        justifyContent: 'center',
        gap: 10,
        opacity,
        zIndex: 25,
      }}
    >
      {SCENES.map((item, index) => {
        const fill = index < active ? 1 : index === active ? localProgress : 0;
        return (
          <div
            key={item.from}
            style={{
              position: 'relative',
              width: 84,
              height: 4,
              borderRadius: 4,
              backgroundColor: 'rgba(255,255,255,0.14)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                position: 'absolute',
                inset: 0,
                width: `${fill * 100}%`,
                backgroundColor: colors.accent,
                boxShadow: '0 0 10px rgba(255,0,0,0.7)',
              }}
            />
          </div>
        );
      })}
    </div>
  );
};

const CtaScene: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const background = interpolate(frame, [0, 8], [0, 1], { extrapolateRight: 'clamp' });
  const logo = spring({
    frame: Math.max(0, frame - 4),
    fps,
    config: { damping: 200, mass: 0.9, stiffness: 90 },
    durationInFrames: 22,
  });
  const pill = spring({
    frame: Math.max(0, frame - 12),
    fps,
    config: { damping: 200, mass: 0.8, stiffness: 130 },
    durationInFrames: 18,
  });
  const badge = spring({
    frame: Math.max(0, frame - 20),
    fps,
    config: { damping: 200, mass: 0.8, stiffness: 130 },
    durationInFrames: 18,
  });
  const glow = 0.6 + 0.4 * Math.sin(frame / 10);

  return (
    <AbsoluteFill style={{ opacity: background, zIndex: 50 }}>
      <AbsoluteFill style={{ backgroundColor: colors.bg }} />

      <div
        style={{
          position: 'absolute',
          width: 1300,
          height: 1300,
          left: -110,
          top: 220,
          borderRadius: '50%',
          background: 'radial-gradient(circle, rgba(255,0,0,0.20) 0%, rgba(255,0,0,0) 65%)',
          opacity: glow,
        }}
      />
      <div
        style={{
          position: 'absolute',
          width: 760,
          height: 760,
          left: 160,
          top: 530,
          borderRadius: '50%',
          border: '1px solid rgba(255,0,0,0.28)',
          boxShadow: '0 0 80px rgba(255,0,0,0.18)',
        }}
      />
      <div
        style={{
          position: 'absolute',
          width: 980,
          height: 980,
          left: 50,
          top: 420,
          borderRadius: '50%',
          border: '1px solid rgba(255,255,255,0.06)',
        }}
      />

      <div
        style={{
          position: 'absolute',
          top: 520,
          left: 0,
          width: layout.width,
          display: 'flex',
          justifyContent: 'center',
          opacity: logo,
          transform: `scale(${0.9 + logo * 0.1})`,
        }}
      >
        <Img
          src={staticFile('brand/wordmark-red.png')}
          style={{
            width: 560,
            filter: 'drop-shadow(0 0 38px rgba(255,0,0,0.45))',
          }}
        />
      </div>

      <div
        style={{
          position: 'absolute',
          top: 1128,
          left: 0,
          width: layout.width,
          display: 'flex',
          justifyContent: 'center',
          opacity: pill,
          transform: `translateY(${(1 - pill) * 24}px)`,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            padding: '24px 44px',
            borderRadius: 999,
            backgroundColor: colors.accent,
            boxShadow: '0 0 44px rgba(255,0,0,0.55)',
          }}
        >
          <div
            style={{
              width: 12,
              height: 12,
              borderRadius: '50%',
              backgroundColor: colors.white,
              boxShadow: '0 0 12px rgba(255,255,255,0.8)',
            }}
          />
          <span
            style={{
              fontFamily: fonts.display,
              fontSize: 40,
              fontWeight: 600,
              letterSpacing: 0.2,
              color: colors.white,
              whiteSpace: 'nowrap',
            }}
          >
            recargasrefillstore.com
          </span>
        </div>
      </div>

      <div
        style={{
          position: 'absolute',
          top: 1298,
          left: 0,
          width: layout.width,
          textAlign: 'center',
          opacity: badge,
          transform: `translateY(${(1 - badge) * 18}px)`,
        }}
      >
        <div
          style={{
            fontFamily: fonts.body,
            fontSize: 26,
            fontWeight: 600,
            letterSpacing: 9,
            color: colors.white,
          }}
        >
          WEB · APP · 24/7
        </div>
        <div
          style={{
            marginTop: 22,
            fontFamily: fonts.body,
            fontSize: 28,
            fontWeight: 300,
            letterSpacing: 1,
            color: 'rgba(255,255,255,0.55)',
          }}
        >
          Recarga tus juegos en segundos
        </div>
      </div>

      <div
        style={{
          position: 'absolute',
          bottom: 66,
          left: 0,
          width: layout.width,
          textAlign: 'center',
          fontFamily: fonts.body,
          fontSize: 15,
          fontWeight: 500,
          letterSpacing: 6,
          color: 'rgba(255,255,255,0.32)',
          opacity: badge,
        }}
      >
        ENTREGA AUTOMÁTICA · PAGO VERIFICADO
      </div>
    </AbsoluteFill>
  );
};

export const RefillPromo: React.FC<Record<string, unknown>> = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const phoneIn = spring({
    frame,
    fps,
    config: { damping: 200, mass: 1, stiffness: 90 },
    durationInFrames: 28,
  });
  const phoneExit = interpolate(frame, [CTA_START, CTA_START + 16], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const floatY = Math.sin(frame / 54) * 3;
  const phoneY = (1 - phoneIn) * 90 + floatY;
  const phoneScale = (0.94 + phoneIn * 0.06) * (1 - (1 - phoneExit) * 0.03);
  const chromeOpacity = interpolate(frame, [CTA_START - 6, CTA_START + 6], [1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });

  return (
    <AbsoluteFill style={{ backgroundColor: colors.bg }}>
      <Background />
      <Audio src={staticFile('audio/voiceover.mp3')} />

      <div style={{ opacity: chromeOpacity }}>
        <BrandBar />
        {SCENES.map((scene) => (
          <Sequence key={scene.from} from={scene.from} durationInFrames={scene.duration}>
            <SceneHeader scene={scene} />
            <SceneFooter scene={scene} />
          </Sequence>
        ))}
        <ProgressBar />
      </div>

      <div
        style={{
          position: 'absolute',
          top: layout.phoneTop,
          left: (layout.width - layout.phoneWidth) / 2,
          transform: `translateY(${phoneY}px) scale(${phoneScale})`,
          transformOrigin: '50% 50%',
          opacity: phoneExit,
          zIndex: 10,
        }}
      >
        <PhoneFrame>
          <ScreenStage />
        </PhoneFrame>
      </div>

      <Sequence from={CTA_START} durationInFrames={60}>
        <CtaScene />
      </Sequence>

      <div
        style={{
          position: 'absolute',
          bottom: 26,
          left: 0,
          width: layout.width,
          textAlign: 'center',
          fontFamily: fonts.body,
          fontSize: 12,
          letterSpacing: 4,
          color: 'rgba(255,255,255,0.2)',
          opacity: chromeOpacity,
        }}
      >
        RECARGAS AUTOMÁTICAS · 24/7
      </div>
    </AbsoluteFill>
  );
};
