// saywhat from a browser: takes the microphone, streams it to saywhat and hands back what is said.
// Plain JavaScript with no dependencies: copy this file into any app.
//
//   import { startDictation } from "./saywhat-client.js";
//
//   const dictation = await startDictation({
//     url: "ws://127.0.0.1:8093/v1/realtime",   // or wss://<machine>.<tailnet>.ts.net:8443/v1/realtime
//     token: "sm_…",                            // an access token (`saywhat token create <name>`), or
//     // ticket: "…",                           // a ticket from `stream.ticket`, got by your app's server
//     language: "auto",                         // optional: "auto" (saywhat's default), "en", "es", …
//     model: "nemotron",                        // optional: saywhat's default model otherwise
//     onPartial: (text) => {},                  // the utterance so far; each one replaces the last
//     onFinal: (text, event) => {},             // the utterance, done (event has language, times and words)
//     onSpeech: (speaking) => {},               // saywhat hears speech start (true) or stop (false)
//     onError: (error) => {},                   // { code, message }
//     onClose: () => {},                        // the stream is over, whoever ended it
//   });
//   dictation.stop();                           // the last words still come, then onClose
//
// The protocol is in saywhat's README ("The stream protocol").

const SAMPLE_RATE = 16000;
const TOKEN = /^[A-Za-z0-9._~-]+$/;

// Runs in the audio thread: makes whatever rate the microphone has into 16 kHz PCM16 and posts it in 100 ms
// pieces (1600 samples, 3200 bytes).
const WORKLET = `
class Pcm16 extends AudioWorkletProcessor {
  constructor() { super(); this.step = sampleRate / ${SAMPLE_RATE}; this.pos = 0; this.out = new Int16Array(1600); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (; this.pos < ch.length; this.pos += this.step) {
      const i = Math.floor(this.pos), f = this.pos - i, a = ch[i], b = i + 1 < ch.length ? ch[i + 1] : a;
      const s = Math.max(-1, Math.min(1, a + (b - a) * f));
      this.out[this.n++] = s < 0 ? s * 32768 : s * 32767;
      if (this.n === this.out.length) {
        this.port.postMessage(this.out.buffer, [this.out.buffer]);
        this.out = new Int16Array(1600);
        this.n = 0;
      }
    }
    this.pos -= ch.length;
    return true;
  }
}
registerProcessor("saywhat-pcm16", Pcm16);
`;

/** Starts dictating. Resolves once the microphone is on; rejects when it cannot be had. */
export async function startDictation({ url, token, ticket, language, model, onPartial, onFinal, onSpeech, onError, onClose }) {
  // Checked here, as the browser's own error for a bad subprotocol would repeat the token.
  if (token !== undefined && !TOKEN.test(token)) throw new Error("That access token has characters a token never has.");

  let ws = null;
  const waiting = []; // audio from before the stream opened
  const media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  let mic;
  try {
    mic = await microphone(media, (chunk) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(chunk);
      else if (ws === null || ws.readyState === WebSocket.CONNECTING) waiting.push(chunk);
    });
    // A browser cannot put a token in a header of a WebSocket, so it goes as a subprotocol. saywhat answers
    // with "saywhat" alone.
    const address = new URL(url);
    if (ticket !== undefined) address.searchParams.set("ticket", ticket);
    ws = new WebSocket(address, token === undefined ? ["saywhat"] : ["saywhat", `saywhat.token.${token}`]);
  } catch (e) {
    media.getTracks().forEach((t) => t.stop());
    void mic?.close();
    throw e;
  }
  ws.binaryType = "arraybuffer";

  let opened = false;
  let over = false;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    media.getTracks().forEach((t) => t.stop());
    void mic.close();
  };

  ws.onopen = () => {
    opened = true;
    // Before the first audio: which model and language, when the app chose them.
    if (language || model) ws.send(JSON.stringify({ type: "session.update", session: { ...(language && { language }), ...(model && { model }) } }));
    for (const chunk of waiting.splice(0)) ws.send(chunk);
  };
  ws.onmessage = (m) => {
    const e = JSON.parse(m.data);
    switch (e.type) {
      case "conversation.item.input_audio_transcription.delta":
        return onPartial?.(e.text);
      case "conversation.item.input_audio_transcription.completed":
        return onFinal?.(e.transcript, e);
      case "input_audio_buffer.speech_started":
        return onSpeech?.(true);
      case "input_audio_buffer.speech_stopped":
        return onSpeech?.(false);
      case "error":
        return onError?.(e.error);
    }
  };
  ws.onclose = () => {
    release();
    // The browser does not say why an upgrade was refused (401, 503, or nothing listening there).
    if (!opened && !over) onError?.({ code: "unreachable", message: "saywhat could not be reached, or did not take the token." });
    over = true;
    onClose?.();
  };

  return {
    /** Stops the microphone; saywhat sends the final of what was last said, then closes the stream. */
    stop() {
      if (over) return;
      over = true;
      release();
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "session.close" }));
      else ws.close();
    },
  };
}

/** Feeds the microphone's audio to `onChunk` as 16 kHz PCM16. Gives the AudioContext, to close. */
async function microphone(media, onChunk) {
  // 16 kHz is asked for, so the browser resamples well. Firefox will not take a microphone into a context of
  // another rate; there the context keeps its own and the worklet resamples.
  let ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  let source;
  try {
    source = ctx.createMediaStreamSource(media);
  } catch {
    void ctx.close();
    ctx = new AudioContext();
    source = ctx.createMediaStreamSource(media);
  }
  try {
    const code = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(code).finally(() => URL.revokeObjectURL(code));
    const node = new AudioWorkletNode(ctx, "saywhat-pcm16", { numberOfOutputs: 0 });
    node.port.onmessage = (m) => onChunk(m.data);
    source.connect(node);
    await ctx.resume();
  } catch (e) {
    void ctx.close();
    throw e;
  }
  return ctx;
}
