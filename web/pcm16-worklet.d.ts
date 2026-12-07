/** Turns float samples at `inputRate` into 16 kHz PCM16 frames of `frame` samples, by linear interpolation. */
export class Pcm16Resampler {
  constructor(inputRate: number, outputRate?: number, frame?: number);
  /** Takes the next samples. Gives the frames they filled, each a new Int16Array. */
  push(samples: Float32Array): Int16Array[];
}
