import React from 'react';
import { CalculateMetadataFunction, Composition, staticFile } from 'remotion';
import { getAudioDurationInSeconds } from '@remotion/media-utils';
import { RefillPromo, RefillPromoProps } from './RefillPromo';
import { VIDEO_CONFIG } from './theme';

const DEFAULT_AUDIO_PATH = 'audio/voiceover.mp3';

const calculateMetadata: CalculateMetadataFunction<RefillPromoProps> = async ({ props }) => {
  const candidate = props.audioFile ?? DEFAULT_AUDIO_PATH;
  try {
    const url = staticFile(candidate);
    const head = await fetch(url, { method: 'HEAD' });
    if (head.ok) {
      const seconds = await getAudioDurationInSeconds(url);
      if (Number.isFinite(seconds) && seconds > 0) {
        return {
          durationInFrames: Math.ceil(seconds * VIDEO_CONFIG.fps),
          props: {
            ...props,
            audioFile: candidate,
          },
        };
      }
    }
  } catch {
    // Sin audio adjunto aún: usa duración base de 21s (630 frames a 30 fps)
  }

  return {
    durationInFrames: VIDEO_CONFIG.defaultDurationInFrames,
    props: {
      ...props,
      audioFile: null,
    },
  };
};

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="RefillPromo"
      component={RefillPromo}
      durationInFrames={VIDEO_CONFIG.defaultDurationInFrames}
      fps={VIDEO_CONFIG.fps}
      width={VIDEO_CONFIG.width}
      height={VIDEO_CONFIG.height}
      defaultProps={{
        audioFile: null,
      }}
      calculateMetadata={calculateMetadata}
    />
  );
};
