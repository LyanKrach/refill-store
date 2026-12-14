export type Redaction = {
  /** Coordinates in the original 1220x2712 screenshot. */
  x: number;
  y: number;
  width: number;
  height: number;
};

export type Capture = {
  src: string;
  /** Pixels removed from the top (Android status bar + Chrome URL bar when visible). */
  top: number;
  /** Pixels removed from the bottom (Android navigation bar). */
  bottom: number;
  redactions?: Redaction[];
};

const URL_CROP = 325;
const PLAIN_CROP = 136;
const BOTTOM_CROP = 250;

const capture = (
  name: string,
  top: number,
  redactions?: Redaction[],
  bottom: number = BOTTOM_CROP,
): Capture => ({
  src: `captures/${name}.jpg`,
  top,
  bottom,
  redactions,
});

export const CAPTURES = {
  home: capture('01', URL_CROP),
  benefits: capture('02', PLAIN_CROP),
  catalog: capture('03', PLAIN_CROP),
  selection: capture('04', PLAIN_CROP),
  packages: capture('05', PLAIN_CROP),
  verified: capture('06', PLAIN_CROP),
  payment: capture('07', URL_CROP),
  bank: capture('08', PLAIN_CROP, [
    { x: 58, y: 448, width: 470, height: 132 },
    { x: 58, y: 634, width: 470, height: 138 },
  ]),
  reference: capture('09', URL_CROP),
  delivered: capture('10', PLAIN_CROP),
};
