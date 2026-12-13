import React from 'react';
import { AbsoluteFill, Audio, Sequence, staticFile, useVideoConfig } from 'remotion';
import { getScaledSceneTimings, PALETTE } from './theme';
import { HookScene } from './scenes/HookScene';
import { SolutionScene } from './scenes/SolutionScene';
import { TrustSpeedScene } from './scenes/TrustSpeedScene';
import { CtaScene } from './scenes/CtaScene';

export type RefillPromoProps = {
  audioFile?: string | null;
};

export const RefillPromo: React.FC<RefillPromoProps> = ({ audioFile = null }) => {
  const { durationInFrames } = useVideoConfig();
  const timings = getScaledSceneTimings(durationInFrames);

  return (
    <AbsoluteFill style={{ backgroundColor: PALETTE.black }}>
      {audioFile ? <Audio src={staticFile(audioFile)} /> : null}

      <Sequence from={timings.hook.start} durationInFrames={timings.hook.duration}>
        <HookScene durationInFrames={timings.hook.duration} />
      </Sequence>

      <Sequence from={timings.solution.start} durationInFrames={timings.solution.duration}>
        <SolutionScene durationInFrames={timings.solution.duration} />
      </Sequence>

      <Sequence from={timings.trust.start} durationInFrames={timings.trust.duration}>
        <TrustSpeedScene durationInFrames={timings.trust.duration} />
      </Sequence>

      <Sequence from={timings.cta.start} durationInFrames={timings.cta.duration}>
        <CtaScene durationInFrames={timings.cta.duration} />
      </Sequence>
    </AbsoluteFill>
  );
};
