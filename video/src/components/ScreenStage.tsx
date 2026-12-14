import {
  Easing,
  Img,
  interpolate,
  staticFile,
  useCurrentFrame,
} from 'remotion';
import { CAPTURES, Capture } from '../captures';
import { layout } from '../theme';
import { TapRipple } from './TapRipple';

const IMAGE_WIDTH = 1220;
const IMAGE_HEIGHT = 2712;

/** Width-fit scale: shows the full capture width and lets the page stack cover vertically. */
const PAGE_SCALE = layout.screenWidth / IMAGE_WIDTH;
/** Height-fit scale: used by full-screen states so the screen is always filled. */
const SCREEN_SCALE = layout.screenHeight / (IMAGE_HEIGHT - 325 - 250);

/** Page offsets (source pixels) measured against common anchors in the captures. */
const PAGE = {
  benefits: 1374,
  catalog: 3009,
  packages: 1461,
};

const HOME_END = 176;
const GAME_START = 176;
const STATE_START = 334;
const CHECKOUT_START = 384;
const REFERENCE_START = 514;
const DONE_START = 608;

const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const;

type LayerProps = {
  capture: Capture;
  scale: number;
  /** Vertical position in screen pixels. */
  y: number;
  opacity?: number;
  zoom?: number;
  zoomOrigin?: string;
  /** Fades the bottom N pixels of the layer to transparent (hides browser chrome). */
  fadeBottom?: number;
};

const CaptureLayer: React.FC<LayerProps> = ({
  capture,
  scale,
  y,
  opacity = 1,
  zoom = 1,
  zoomOrigin = '50% 50%',
  fadeBottom,
}) => {
  const width = IMAGE_WIDTH * scale;
  const height = (IMAGE_HEIGHT - capture.top - capture.bottom) * scale;

  return (
    <div
      style={{
        position: 'absolute',
        left: (layout.screenWidth - width) / 2,
        top: y,
        width,
        height,
        overflow: 'hidden',
        opacity,
        maskImage: fadeBottom
          ? `linear-gradient(to bottom, #000 calc(100% - ${fadeBottom}px), transparent 100%)`
          : undefined,
        WebkitMaskImage: fadeBottom
          ? `linear-gradient(to bottom, #000 calc(100% - ${fadeBottom}px), transparent 100%)`
          : undefined,
      }}
    >
      <div
        style={{
          position: 'absolute',
          inset: 0,
          transform: zoom === 1 ? undefined : `scale(${zoom})`,
          transformOrigin: zoomOrigin,
        }}
      >
        <Img
          src={staticFile(capture.src)}
          style={{
            position: 'absolute',
            left: 0,
            top: -capture.top * scale,
            width,
            height: IMAGE_HEIGHT * scale,
            objectFit: 'fill',
          }}
        />

        {capture.redactions?.map((redaction, index) => (
          <div
            key={index}
            style={{
              position: 'absolute',
              left: redaction.x * scale,
              top: (redaction.y - capture.top) * scale,
              width: redaction.width * scale,
              height: redaction.height * scale,
              borderRadius: 14,
              backdropFilter: 'blur(10px)',
              WebkitBackdropFilter: 'blur(10px)',
              backgroundColor: 'rgba(0,0,0,0.55)',
              border: '1px solid rgba(255,0,0,0.18)',
              boxShadow: 'inset 0 0 20px rgba(0,0,0,0.35)',
            }}
          />
        ))}
      </div>
    </div>
  );
};

const HomePhase: React.FC = () => {
  const frame = useCurrentFrame();
  const scroll = interpolate(frame, [12, 134], [0, PAGE.catalog], {
    ...clamp,
    easing: Easing.inOut(Easing.cubic),
  });

  return (
    <>
      <CaptureLayer
        capture={CAPTURES.home}
        scale={PAGE_SCALE}
        y={(0 - scroll) * PAGE_SCALE}
      />
      <CaptureLayer
        capture={CAPTURES.benefits}
        scale={PAGE_SCALE}
        y={(PAGE.benefits - scroll) * PAGE_SCALE}
      />
      <CaptureLayer
        capture={CAPTURES.catalog}
        scale={PAGE_SCALE}
        y={(PAGE.catalog - scroll) * PAGE_SCALE}
      />
    </>
  );
};

const GamePhase: React.FC = () => {
  const frame = useCurrentFrame();
  const pageIn = interpolate(frame, [GAME_START, GAME_START + 8], [1, 0], {
    ...clamp,
    easing: Easing.out(Easing.cubic),
  });
  const scroll = interpolate(frame, [281, 332], [0, PAGE.packages], {
    ...clamp,
    easing: Easing.inOut(Easing.cubic),
  });
  const introZoom = interpolate(frame, [GAME_START + 8, 276], [1, 1.03], {
    ...clamp,
    easing: Easing.out(Easing.cubic),
  });
  const packagesOpacity = interpolate(frame, [281, 296], [0, 1], clamp);

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        transform: `translateY(${pageIn * layout.screenHeight}px)`,
      }}
    >
      <CaptureLayer
        capture={CAPTURES.selection}
        scale={PAGE_SCALE}
        y={(0 - scroll) * PAGE_SCALE}
        zoom={introZoom}
        zoomOrigin="50% 62%"
      />
      <CaptureLayer
        capture={CAPTURES.packages}
        scale={PAGE_SCALE}
        y={(PAGE.packages - scroll) * PAGE_SCALE}
        opacity={packagesOpacity}
      />
    </div>
  );
};

const VerifiedPhase: React.FC = () => {
  const frame = useCurrentFrame();
  const verifiedOpacity = interpolate(frame, [STATE_START + 1, STATE_START + 7], [0, 1], clamp);

  return (
    <>
      <CaptureLayer
        capture={CAPTURES.packages}
        scale={PAGE_SCALE}
        y={0}
      />
      <CaptureLayer
        capture={CAPTURES.verified}
        scale={PAGE_SCALE}
        y={0}
        opacity={verifiedOpacity}
      />
    </>
  );
};

const CheckoutPhase: React.FC = () => {
  const frame = useCurrentFrame();
  const pageIn = interpolate(frame, [CHECKOUT_START, CHECKOUT_START + 8], [1, 0], {
    ...clamp,
    easing: Easing.out(Easing.cubic),
  });
  const scroll = interpolate(frame, [414, 474], [0, 1775], {
    ...clamp,
    easing: Easing.inOut(Easing.cubic),
  });
  const paymentZoom = interpolate(frame, [CHECKOUT_START + 8, 414], [1, 1.025], {
    ...clamp,
    easing: Easing.out(Easing.cubic),
  });
  const bankOpacity = interpolate(frame, [414, 423], [0, 1], clamp);

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        transform: `translateY(${pageIn * layout.screenHeight}px)`,
      }}
    >
      <CaptureLayer
        capture={CAPTURES.payment}
        scale={SCREEN_SCALE}
        y={-scroll * SCREEN_SCALE}
        zoom={paymentZoom}
        zoomOrigin="50% 72%"
        fadeBottom={130}
      />
      <CaptureLayer
        capture={CAPTURES.bank}
        scale={SCREEN_SCALE}
        y={(1775 - scroll) * SCREEN_SCALE}
        opacity={bankOpacity}
      />
    </div>
  );
};

const ReferencePhase: React.FC = () => {
  const frame = useCurrentFrame();
  const progress = interpolate(frame, [REFERENCE_START, REFERENCE_START + 12], [0, 1], {
    ...clamp,
    easing: Easing.inOut(Easing.cubic),
  });
  const referenceOpacity = interpolate(progress, [0.8, 1], [0, 1], clamp);
  const zoom = interpolate(frame, [REFERENCE_START + 12, 596], [1, 1.02], {
    ...clamp,
    easing: Easing.out(Easing.cubic),
  });

  return (
    <>
      <CaptureLayer
        capture={CAPTURES.bank}
        scale={SCREEN_SCALE}
        y={-483 * progress}
      />
      <CaptureLayer
        capture={CAPTURES.reference}
        scale={SCREEN_SCALE}
        y={483 * (1 - progress)}
        opacity={referenceOpacity}
        zoom={zoom}
        zoomOrigin="52% 58%"
        fadeBottom={130}
      />
    </>
  );
};

const DonePhase: React.FC = () => {
  const frame = useCurrentFrame();
  const pageIn = interpolate(frame, [DONE_START, DONE_START + 8], [1, 0], {
    ...clamp,
    easing: Easing.out(Easing.cubic),
  });
  const zoom = interpolate(frame, [DONE_START + 8, 688], [1, 1.03], {
    ...clamp,
    easing: Easing.out(Easing.cubic),
  });

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        transform: `translateY(${pageIn * layout.screenHeight}px)`,
      }}
    >
      <CaptureLayer
        capture={CAPTURES.delivered}
        scale={SCREEN_SCALE}
        y={0}
        zoom={zoom}
        zoomOrigin="50% 34%"
      />
    </div>
  );
};

const TapAt: React.FC<{ from: number; x: number; y: number }> = ({ from, x, y }) => {
  const frame = useCurrentFrame();
  if (frame < from) {
    return null;
  }
  return <TapRipple x={x} y={y} start={from} />;
};

export const ScreenStage: React.FC = () => {
  const frame = useCurrentFrame();

  return (
    <div style={{ position: 'absolute', inset: 0 }}>
      {frame < HOME_END + 10 && <HomePhase />}
      {frame >= GAME_START && frame < STATE_START + 12 && <GamePhase />}
      {frame >= STATE_START && frame < 392 && <VerifiedPhase />}
      {frame >= CHECKOUT_START && frame < REFERENCE_START + 2 && <CheckoutPhase />}
      {frame >= REFERENCE_START && frame < DONE_START + 10 && <ReferencePhase />}
      {frame >= DONE_START && <DonePhase />}

      <TapAt from={146} x={25} y={38} />
      <TapAt from={354} x={66} y={90} />
      <TapAt from={578} x={52} y={58} />
    </div>
  );
};
