// saywhat/web: dictation from a browser. A source takes the microphone, streams it to saywhat and hands back
// what is said. It fits tofu's `DictationSource` by shape, for `<tofu-dictate>`, and works without it too.
// Plain JavaScript with no dependencies; the types are in index.d.ts.
//
//   import { saywhatSource, WORKLET_FILE } from "saywhat/web";
//
//   dictate.source = saywhatSource({
//     connect: async () => ({ url: `wss://${location.host}/api/dictate` }),
//     worklet: "/dictate-worklet.js",   // where the page serves web/pcm16-worklet.js (WORKLET_FILE, on the server)
//   });
//
// The protocol is in saywhat's README ("The stream protocol").

const TOKEN = /^[A-Za-z0-9._~-]+$/;
const PROTOCOL = "saywhat";
const PROCESSOR = "saywhat-pcm16";
// After session.close, how long saywhat has to send the last final and close before the socket is closed here.
const CLOSE_WAIT_MS = 10_000;

/** The worklet's absolute path on disk, for an app's server to serve. Empty in a browser. */
export const WORKLET_FILE = (() => {
  const url = new URL("./pcm16-worklet.js", import.meta.url);
  if (url.protocol !== "file:") return "";
  const path = decodeURIComponent(url.pathname);
  return /^\/[A-Za-z]:/.test(path) ? path.slice(1) : path; // "/C:/…" on Windows
})();

/** The subprotocol that carries an access token: give it in `protocols`. Throws for a string no token can be. */
export function tokenProtocol(token) {
  // Checked here, as the browser's own error for a bad subprotocol would repeat the token.
  if (typeof token !== "string" || !TOKEN.test(token)) throw new Error("That access token has characters a token never has.");
  return `${PROTOCOL}.token.${token}`;
}

/** A dictation source that streams to saywhat. */
export function saywhatSource({ connect, worklet, model }) {
  if (typeof connect !== "function") throw new TypeError("saywhatSource needs connect: () => ({ url, protocols? }).");
  if (typeof worklet !== "string" || worklet === "") throw new TypeError("saywhatSource needs worklet: the address the page serves pcm16-worklet.js at.");
  return {
    start: (options, on) => start({ connect, worklet, model, language: options?.language }, on),
  };
}

async function start({ connect, worklet, model, language }, on) {
  // Asked for beside the microphone, so a slow one does not hold up the other. Its failure is seen below.
  const target = Promise.resolve()
    .then(() => connect())
    .then(
      (t) => ({ ok: true, t }),
      (e) => ({ ok: false, e }),
    );

  let ws = null;
  let opened = false;
  let stopping = false;
  let ended = false;
  let closeTimer;
  const waiting = []; // audio from before the stream opened
  const mic = await microphone(worklet, (chunk) => {
    if (stopping) return; // a frame the worklet posted as it was stopped would come after session.close
    if (ws?.readyState === WebSocket.OPEN) ws.send(chunk);
    else if (ws === null || ws.readyState === WebSocket.CONNECTING) waiting.push(chunk);
  });

  const got = await target;
  try {
    if (!got.ok) throw fault("unreachable", `Where saywhat is could not be found: ${got.e?.message ?? got.e}`);
    const { url, protocols = [] } = got.t ?? {};
    // A browser cannot put a token in a header of a WebSocket, so it goes as a subprotocol beside "saywhat".
    // saywhat, or a relay in front of it, answers with "saywhat" alone.
    ws = new WebSocket(url, [PROTOCOL, ...protocols.filter((p) => p !== PROTOCOL)]);
  } catch (e) {
    mic.release();
    throw e?.code ? e : fault("unreachable", e?.message ?? String(e));
  }
  ws.binaryType = "arraybuffer";

  const close = () => {
    ws.send(JSON.stringify({ type: "session.close" }));
    closeTimer = setTimeout(() => ws.close(), CLOSE_WAIT_MS);
  };

  ws.onopen = () => {
    opened = true;
    // Before the first audio: which model and language, when the app chose them.
    if (language || model) ws.send(JSON.stringify({ type: "session.update", session: { ...(language && { language }), ...(model && { model }) } }));
    for (const chunk of waiting.splice(0)) ws.send(chunk);
    if (stopping) close();
  };
  ws.onmessage = (m) => {
    if (typeof m.data !== "string") return;
    let e;
    try {
      e = JSON.parse(m.data);
    } catch {
      return;
    }
    switch (e?.type) {
      case "conversation.item.input_audio_transcription.delta":
        return on.partial(e.text);
      case "conversation.item.input_audio_transcription.completed":
        return on.final(e.transcript, e);
      case "input_audio_buffer.speech_started":
        return on.speech(true);
      case "input_audio_buffer.speech_stopped":
        return on.speech(false);
      case "error":
        return on.error(fault(e.error?.code ?? "error", e.error?.message ?? "saywhat sent an error."));
    }
  };
  ws.onclose = () => {
    if (ended) return;
    ended = true;
    clearTimeout(closeTimer);
    mic.release();
    // The browser does not say why an upgrade was refused (401, 503, or nothing listening there).
    if (!opened) on.error(fault("unreachable", "saywhat could not be reached, or did not let this page in."));
    on.end();
  };

  return {
    /** Stops the microphone. saywhat sends the final of what was last said, then the stream ends. */
    stop() {
      if (stopping || ended) return;
      stopping = true;
      mic.release();
      // Still opening: the audio waiting for it is sent when it opens, then session.close.
      if (ws.readyState === WebSocket.OPEN) close();
    },
  };
}

/** Feeds the microphone's audio to `onChunk` as 16 kHz PCM16. Rejects with { code, message } when it cannot. */
async function microphone(worklet, onChunk) {
  if (!navigator.mediaDevices?.getUserMedia) throw fault("no_mic", "This page cannot use a microphone: it needs localhost or HTTPS.");
  let media;
  try {
    media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    if (e?.name === "NotAllowedError" || e?.name === "SecurityError") throw fault("mic_denied", "The browser did not let this page use the microphone.");
    if (e?.name === "NotFoundError" || e?.name === "OverconstrainedError") throw fault("no_mic", "There is no microphone.");
    throw fault("no_mic", `The microphone could not be opened: ${e?.message ?? e}`);
  }

  // 16 kHz is asked for, so the browser resamples well. Firefox will not take a microphone into a context of
  // another rate; there the context keeps its own and the worklet resamples.
  let ctx;
  try {
    ctx = new AudioContext({ sampleRate: 16000 });
    let source;
    try {
      source = ctx.createMediaStreamSource(media);
    } catch {
      void ctx.close();
      ctx = new AudioContext();
      source = ctx.createMediaStreamSource(media);
    }
    try {
      await ctx.audioWorklet.addModule(worklet);
    } catch {
      throw fault("no_mic", `The audio worklet could not be loaded from ${worklet}.`);
    }
    const node = new AudioWorkletNode(ctx, PROCESSOR, { numberOfOutputs: 0 });
    node.port.onmessage = (m) => onChunk(m.data);
    source.connect(node);
    await ctx.resume();
  } catch (e) {
    media.getTracks().forEach((t) => t.stop());
    void ctx?.close();
    throw e?.code ? e : fault("no_mic", `The microphone could not be opened: ${e?.message ?? e}`);
  }

  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      media.getTracks().forEach((t) => t.stop());
      void ctx.close();
    },
  };
}

function fault(code, message) {
  return { code, message };
}
