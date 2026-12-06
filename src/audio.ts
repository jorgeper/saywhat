// Audio helpers: WAV in and out, and a simple voice detector. Audio is PCM16 little-endian, 16 kHz, mono.

export const SAMPLE_RATE = 16_000;
/** Bytes of audio in one second. */
export const BYTES_PER_SECOND = SAMPLE_RATE * 2;

/** PCM16 16 kHz mono audio as a WAV file. */
export function wav(pcm: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44 + pcm.byteLength);
  const v = new DataView(out.buffer);
  const text = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  v.setUint32(4, 36 + pcm.byteLength, true);
  text(8, "WAVE");
  text(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, SAMPLE_RATE, true);
  v.setUint32(28, BYTES_PER_SECOND, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, "data");
  v.setUint32(40, pcm.byteLength, true);
  out.set(pcm, 44);
  return out;
}

/**
 * The samples of a WAV file, which must be PCM16, 16 kHz and mono; bytes that do not start with "RIFF" are taken
 * to be raw PCM16 16 kHz mono already. Throws an Error saying what the file is when it is something else.
 */
export function pcmOf(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return bytes;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  let format: { codec: number; channels: number; rate: number; bits: number } | null = null;
  while (at + 8 <= bytes.byteLength) {
    const id = tag(at);
    const size = v.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt " && body + 16 <= bytes.byteLength) {
      format = { codec: v.getUint16(body, true), channels: v.getUint16(body + 2, true), rate: v.getUint32(body + 4, true), bits: v.getUint16(body + 14, true) };
    } else if (id === "data") {
      if (format === null) throw new Error("The WAV file has no format before its audio.");
      const { codec, channels, rate, bits } = format;
      // 0xFFFE is WAVE_FORMAT_EXTENSIBLE, which carries plain PCM as well.
      if ((codec !== 1 && codec !== 0xfffe) || channels !== 1 || rate !== SAMPLE_RATE || bits !== 16) {
        throw new Error(`The WAV file is ${channels} channel(s), ${rate} Hz, ${bits}-bit (format ${codec}); saywhat takes 16-bit PCM, 16000 Hz, mono.`);
      }
      return bytes.subarray(body, Math.min(body + size, bytes.byteLength));
    }
    at = body + size + (size % 2);
  }
  throw new Error("The WAV file has no audio.");
}

/** What the voice detector says when speech starts or stops; `at` is seconds of audio since the session began. */
export type VadEvent = { type: "speech_started" | "speech_stopped"; at: number };

const FRAME = 320; // 20 ms
const START_FRAMES = 3;

/**
 * Tells speech from silence by loudness, against a noise floor it learns from the quiet. It only says when someone
 * starts and stops talking, for a client's display; where an utterance ends is the model's call.
 */
export class Vad {
  private floor = 0.003;
  private loud = 0;
  private quietMs = 0;
  private speaking = false;
  private samples = 0;
  private carry = new Int16Array(0);

  constructor(private stopAfterMs: number) {}

  /** Reads more audio and gives what changed in it. */
  push(pcm: Uint8Array): VadEvent[] {
    const fresh = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.byteLength & ~1)));
    const all = new Int16Array(this.carry.length + fresh.length);
    all.set(this.carry);
    all.set(fresh, this.carry.length);
    const out: VadEvent[] = [];
    let at = 0;
    for (; at + FRAME <= all.length; at += FRAME) {
      let sum = 0;
      for (let i = at; i < at + FRAME; i++) sum += (all[i]! / 32768) ** 2;
      const rms = Math.sqrt(sum / FRAME);
      const voiced = rms > Math.max(this.floor * 4, 0.01);
      if (!voiced) this.floor = this.floor * 0.95 + rms * 0.05;
      this.samples += FRAME;
      if (voiced) {
        this.loud++;
        this.quietMs = 0;
        if (!this.speaking && this.loud >= START_FRAMES) {
          this.speaking = true;
          out.push({ type: "speech_started", at: (this.samples - START_FRAMES * FRAME) / SAMPLE_RATE });
        }
      } else {
        this.loud = 0;
        this.quietMs += 20;
        if (this.speaking && this.quietMs >= this.stopAfterMs) {
          this.speaking = false;
          out.push({ type: "speech_stopped", at: (this.samples - (this.quietMs / 1000) * SAMPLE_RATE) / SAMPLE_RATE });
        }
      }
    }
    this.carry = all.slice(at);
    return out;
  }

  /** Forgets that someone was speaking, as after a commit or a clear; time goes on. */
  reset(): VadEvent[] {
    this.loud = 0;
    this.quietMs = 0;
    if (!this.speaking) return [];
    this.speaking = false;
    return [{ type: "speech_stopped", at: this.samples / SAMPLE_RATE }];
  }
}
