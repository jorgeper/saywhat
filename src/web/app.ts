import { call, CallError } from "spacemonkey/web";
import type { Ticket } from "../methods.ts";

// A page to try saywhat: it takes the microphone, streams it to the audio stream and shows what comes back.

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const me = await call<{ kind: string; name?: string; id?: string; picture?: string }>("me").catch(() => null);
const shell = document.querySelector("tofu-shell")!;
if (me?.kind === "person") {
  shell.setAttribute("user", me.name ?? me.id ?? "");
  if (me.picture) shell.setAttribute("user-pic", me.picture);
}
const { toast } = await import("tofu");
const say = (e: unknown) => toast(e instanceof CallError ? e.message : e instanceof Error ? e.message : "Something went wrong.");
const status = (s: string) => ($("status").textContent = s);

// Runs in the audio thread: takes the microphone at whatever rate it has, makes it 16 kHz PCM16 and posts it
// in 100 ms pieces.
const WORKLET = `
class Pcm16 extends AudioWorkletProcessor {
  constructor() { super(); this.step = sampleRate / 16000; this.pos = 0; this.out = new Int16Array(1600); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (; this.pos < ch.length; this.pos += this.step) {
      const i = Math.floor(this.pos), f = this.pos - i, a = ch[i], b = i + 1 < ch.length ? ch[i + 1] : a;
      const s = Math.max(-1, Math.min(1, a + (b - a) * f));
      this.out[this.n++] = s < 0 ? s * 32768 : s * 32767;
      if (this.n === this.out.length) { this.port.postMessage(this.out.buffer, [this.out.buffer]); this.out = new Int16Array(1600); this.n = 0; }
    }
    this.pos -= ch.length;
    return true;
  }
}
registerProcessor("pcm16", Pcm16);
`;

type Running = { ws: WebSocket; media: MediaStream; audio: AudioContext };
let running: Running | null = null;

const models = await call<{ name: string; default: boolean; ready: boolean }[]>("models.list").catch((e) => (say(e), []));
$("model").replaceChildren(
  ...models.map((m) => {
    const o = document.createElement("option");
    o.value = m.name;
    o.textContent = `${m.name}${m.ready ? "" : " (not ready)"}`;
    o.selected = m.default;
    return o;
  }),
);

function line(text: string, language: string | null): void {
  const row = document.createElement("div");
  row.className = "t-card";
  const tag = document.createElement("span");
  tag.className = "lang";
  tag.textContent = language ?? "";
  row.append(tag, text);
  $("transcript").append(row);
}

async function start(): Promise<void> {
  const media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  const audio = new AudioContext();
  let ws: WebSocket;
  try {
    await audio.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" })));
    const t = await call<Ticket>("stream.ticket");
    // Through Tailscale Serve the stream is on this same address; on this computer it has its own port.
    const where = location.protocol === "https:" ? `wss://${location.host}${t.path}` : `ws://${location.hostname}:${t.port}${t.path}`;
    ws = new WebSocket(`${where}?ticket=${encodeURIComponent(t.ticket)}`);
  } catch (e) {
    media.getTracks().forEach((track) => track.stop());
    void audio.close();
    throw e;
  }
  ws.binaryType = "arraybuffer";
  running = { ws, media, audio };
  const node = new AudioWorkletNode(audio, "pcm16");
  node.port.onmessage = (m) => ws.readyState === WebSocket.OPEN && ws.send(m.data as ArrayBuffer);
  ws.onopen = () => {
    if (running?.ws !== ws) return ws.close();
    ws.send(JSON.stringify({ type: "session.update", session: { model: $<HTMLSelectElement>("model").value, language: $<HTMLSelectElement>("language").value } }));
    audio.createMediaStreamSource(media).connect(node);
    status("Listening…");
    $("talk").textContent = "Stop";
  };
  ws.onmessage = (m) => {
    const e = JSON.parse(String(m.data));
    if (e.type === "conversation.item.input_audio_transcription.delta") $("partial").textContent = e.text;
    else if (e.type === "conversation.item.input_audio_transcription.completed") {
      $("partial").textContent = "";
      line(e.transcript, e.language);
    } else if (e.type === "input_audio_buffer.speech_started") status("Hearing you…");
    else if (e.type === "input_audio_buffer.speech_stopped") status("Listening…");
    else if (e.type === "error") toast(e.error.message);
  };
  ws.onclose = () => {
    if (running?.ws === ws) stop(false);
  };
}

function stop(ask: boolean): void {
  const r = running;
  if (r === null) return;
  running = null;
  r.media.getTracks().forEach((t) => t.stop());
  void r.audio.close();
  // Asks for the last words before the stream closes; the server closes it after them.
  if (ask && r.ws.readyState === WebSocket.OPEN) r.ws.send(JSON.stringify({ type: "session.close" }));
  else if (r.ws.readyState !== WebSocket.CLOSED) r.ws.close();
  status("Press Start and say something.");
  $("talk").textContent = "Start talking";
}

let starting = false;
$<HTMLFormElement>("controls").onsubmit = (e) => {
  e.preventDefault();
  if (starting) return;
  if (running) return stop(true);
  starting = true;
  start()
    .catch((err) => (say(err), stop(false)))
    .finally(() => (starting = false));
};
