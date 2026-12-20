/** The decoder half of jpeg-js (pure JavaScript), used to downscale JPEG logos (document-logo.ts). */
declare module "jpeg-js/lib/decoder.js" {
  export default function decode(
    jpegData: Uint8Array,
    opts: {
      useTArray: true;
      formatAsRGBA?: boolean;
      colorTransform?: boolean;
      tolerantDecoding?: boolean;
      maxResolutionInMP?: number;
      maxMemoryUsageInMB?: number;
    },
  ): { width: number; height: number; data: Uint8Array };
}

/** The encoder half, for tests only. */
declare module "jpeg-js/lib/encoder.js" {
  export default function encode(
    image: { width: number; height: number; data: Uint8Array },
    quality?: number,
  ): { width: number; height: number; data: Uint8Array };
}
