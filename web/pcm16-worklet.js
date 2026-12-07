// saywhat's AudioWorklet: makes whatever rate the microphone has into 16 kHz PCM16 and posts it in 100 ms pieces
// (1600 samples, 3200 bytes). It is a file of its own, as a page whose CSP is `script-src 'self'` will not load a
// worklet from a `blob:` or `data:` URL. Serve it from the page's own origin and give its address as `worklet`.

/** Turns float samples at `inputRate` into 16 kHz PCM16 frames of `frame` samples, by linear interpolation. */
export class Pcm16Resampler {
  constructor(inputRate, outputRate = 16000, frame = 1600) {
    this.step = inputRate / outputRate;
    this.pos = 0;
    this.frame = frame;
    this.out = new Int16Array(frame);
    this.n = 0;
  }

  /** Takes the next samples. Gives the frames they filled, each a new Int16Array. */
  push(samples) {
    const frames = [];
    for (; this.pos < samples.length; this.pos += this.step) {
      const i = Math.floor(this.pos);
      const f = this.pos - i;
      const a = samples[i];
      const b = i + 1 < samples.length ? samples[i + 1] : a;
      const s = Math.max(-1, Math.min(1, a + (b - a) * f));
      this.out[this.n++] = s < 0 ? s * 32768 : s * 32767;
      if (this.n === this.frame) {
        frames.push(this.out);
        this.out = new Int16Array(this.frame);
        this.n = 0;
      }
    }
    this.pos -= samples.length;
    return frames;
  }
}

// Only in the audio thread: elsewhere (a test) this file is just the resampler.
if (typeof AudioWorkletProcessor !== "undefined") {
  class Pcm16 extends AudioWorkletProcessor {
    constructor() {
      super();
      // `sampleRate` is the AudioContext's, a global of the audio thread.
      this.resampler = new Pcm16Resampler(sampleRate);
    }
    process(inputs) {
      const ch = inputs[0] && inputs[0][0];
      if (ch) for (const f of this.resampler.push(ch)) this.port.postMessage(f.buffer, [f.buffer]);
      return true;
    }
  }
  registerProcessor("saywhat-pcm16", Pcm16);
}
