import { loadFont as loadOutfit } from '@remotion/google-fonts/Outfit';
import { loadFont as loadSpaceGrotesk } from '@remotion/google-fonts/SpaceGrotesk';

const display = loadSpaceGrotesk('normal', {
  weights: ['500', '600', '700'],
  subsets: ['latin'],
});

const body = loadOutfit('normal', {
  weights: ['300', '400', '500', '600', '700'],
  subsets: ['latin'],
});

export const fonts = {
  display: display.fontFamily,
  body: body.fontFamily,
};

export const colors = {
  bg: '#000000',
  accent: '#FF0000',
  white: '#FFFFFF',
  muted: 'rgba(255, 255, 255, 0.62)',
  faint: 'rgba(255, 255, 255, 0.34)',
};

export const layout = {
  width: 1080,
  height: 1920,
  phoneTop: 338,
  phoneWidth: 660,
  phoneHeight: 1204,
  screenWidth: 628,
  screenHeight: 1172,
};
