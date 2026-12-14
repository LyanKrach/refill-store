import { getAudioDurationInSeconds } from '@remotion/media-utils';
import { CalculateMetadataFunction, Composition, staticFile } from 'remotion';
import audioMeta from './audio-meta.json';
import { RefillPromo } from './Promo';

export const FPS = 30;
const FALLBACK_DURATION_IN_FRAMES = 720;
const TAIL_IN_FRAMES = 12;

type PromoProps = Record<string, unknown>;

export const calculatePromoMetadata: CalculateMetadataFunction<PromoProps> = async () => {
  let durationInSeconds: number | null = null;

  try {
    const measured = await getAudioDurationInSeconds(staticFile('audio/voiceover.mp3'));
    if (Number.isFinite(measured) && measured > 0) {
      durationInSeconds = measured;
    }
  } catch {
    // calculateMetadata also runs in Node.js, where the audio tag is unavailable.
  }

  if (durationInSeconds === null && audioMeta.durationInSeconds > 0) {
    // Fallback for Node renders: the audio-tag helper is browser-only.
    // audio-meta.json mirrors the duration of the generated edge-tts voiceover.
    durationInSeconds = audioMeta.durationInSeconds;
  }

  return {
    fps: FPS,
    width: 1080,
    height: 1920,
    durationInFrames: durationInSeconds
      ? Math.round(durationInSeconds * FPS) + TAIL_IN_FRAMES
      : FALLBACK_DURATION_IN_FRAMES,
  };
};

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="RefillPromo"
      component={RefillPromo}
      durationInFrames={744}
      fps={FPS}
      width={1080}
      height={1920}
      defaultProps={{}}
      calculateMetadata={calculatePromoMetadata}
    />
  );
};
