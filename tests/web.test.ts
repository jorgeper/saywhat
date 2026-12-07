import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { type DictationError, type DictationHandlers, saywhatSource, tokenProtocol, WORKLET_FILE } from "../web/index.js";
import { Pcm16Resampler } from "../web/pcm16-worklet.js";

// saywhat/web in a browser that is faked: a microphone and an AudioContext that do nothing, and a WebSocket the
// test opens, talks through and closes.

test("the resampler gives 100 ms frames of 16 kHz PCM16 from any rate", () => {
  const r = new Pcm16Resampler(48000);
  // 0.25 s at 48 kHz, in the 128-sample blocks an AudioWorklet gets.
  const frames: Int16Array[] = [];
  for (let i = 0; i < 12000 / 128; i++) frames.push(...r.push(new Float32Array(128).fill(0.5)));
  // 93 blocks are 11904 samples, 3968 at 16 kHz: two whole frames of 1600.
  expect(frames).toHaveLength(2);
  expect(frames.every((f) => f.length === 1600)).toBe(true);
  expect(frames[0]![0]).toBe(Math.trunc(0.5 * 32767));
});

test("the resampler keeps every third sample at 48 kHz, and its place across blocks", () => {
  const r = new Pcm16Resampler(48000, 16000, 4);
  const ramp = (from: number) => Float32Array.from({ length: 6 }, (_, i) => (from + i) / 100);
  const frames = [...r.push(ramp(0)), ...r.push(ramp(6))];
  expect(frames).toHaveLength(1);
  expect([...frames[0]!]).toEqual([0, 3, 6, 9].map((n) => Math.trunc((n / 100) * 32767)));
});

test("the resampler passes 16 kHz through, and clips", () => {
  const r = new Pcm16Resampler(16000, 16000, 4);
  const [f] = r.push(Float32Array.from([-2, -1, 1, 2]));
  expect([...f!]).toEqual([-32768, -32768, 32767, 32767]);
});

test("WORKLET_FILE is the worklet on disk", () => {
  expect(existsSync(WORKLET_FILE)).toBe(true);
  expect(WORKLET_FILE.endsWith("pcm16-worklet.js")).toBe(true);
});

test("a token goes in a subprotocol, and only a token's characters", () => {
  expect(tokenProtocol("sm_abc-1.2")).toBe("saywhat.token.sm_abc-1.2");
  expect(() => tokenProtocol("a b")).toThrow();
});

// --- the fakes ---------------------------------------------------------------------------------------------

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  binaryType = "blob";
  sent: (string | ArrayBuffer)[] = [];
  onopen?: () => void;
  onmessage?: (m: { data: unknown }) => void;
  onclose?: () => void;
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    sockets.push(this);
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close() {
    this.closed();
  }
  // What saywhat does:
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  say(event: object) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  closed() {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
  messages() {
    return this.sent.filter((s) => typeof s === "string").map((s) => JSON.parse(s as string));
  }
  audio() {
    return this.sent.filter((s) => typeof s !== "string");
  }
}

let sockets: FakeSocket[];
let mic: { stopped: number; fail?: string; chunk?: (c: ArrayBuffer) => void; worklets: string[] };
const saved: Record<string, unknown> = {};
const globals = ["WebSocket", "AudioContext", "AudioWorkletNode", "navigator"] as const;

beforeEach(() => {
  sockets = [];
  mic = { stopped: 0, worklets: [] };
  for (const g of globals) saved[g] = (globalThis as Record<string, unknown>)[g];
  const fakes: Record<string, unknown> = {
    WebSocket: FakeSocket,
    navigator: {
      mediaDevices: {
        getUserMedia: async () => {
          if (mic.fail) throw Object.assign(new Error(mic.fail), { name: mic.fail });
          return { getTracks: () => [{ stop: () => void mic.stopped++ }] };
        },
      },
    },
    AudioContext: class {
      audioWorklet = { addModule: async (url: string) => void mic.worklets.push(url) };
      createMediaStreamSource = () => ({ connect: () => {} });
      resume = async () => {};
      close = async () => {};
    },
    AudioWorkletNode: class {
      port = {
        set onmessage(f: (m: { data: ArrayBuffer }) => void) {
          mic.chunk = (c) => f({ data: c });
        },
      };
    },
  };
  for (const g of globals) Object.defineProperty(globalThis, g, { value: fakes[g], configurable: true, writable: true });
});
afterEach(() => {
  for (const g of globals) Object.defineProperty(globalThis, g, { value: saved[g], configurable: true, writable: true });
});

type Seen = { partial: string[]; final: [string, unknown][]; speech: boolean[]; error: DictationError[]; end: number };
function handlers(): { on: DictationHandlers; seen: Seen } {
  const seen: Seen = { partial: [], final: [], speech: [], error: [], end: 0 };
  return {
    seen,
    on: {
      partial: (t) => void seen.partial.push(t),
      final: (t, info) => void seen.final.push([t, info]),
      speech: (s) => void seen.speech.push(s),
      error: (e) => void seen.error.push(e),
      end: () => void seen.end++,
    },
  };
}

const source = (connect = () => ({ url: "wss://example.test/api/dictate" })) => saywhatSource({ connect, worklet: "/dictate-worklet.js", model: "nemotron" });

// --- the source ----------------------------------------------------------------------------------------------

test("a dictation: audio waits for the socket, events become calls, stop asks for the last final", async () => {
  const { on, seen } = handlers();
  const d = await source().start({ language: "es" }, on);
  expect(mic.worklets).toEqual(["/dictate-worklet.js"]);
  const ws = sockets[0]!;
  expect(ws.url).toBe("wss://example.test/api/dictate");
  expect(ws.protocols).toEqual(["saywhat"]);

  mic.chunk!(new ArrayBuffer(3200));
  expect(ws.sent).toHaveLength(0);
  ws.open();
  expect(ws.messages()).toEqual([{ type: "session.update", session: { language: "es", model: "nemotron" } }]);
  expect(ws.audio()).toHaveLength(1);
  mic.chunk!(new ArrayBuffer(3200));
  expect(ws.audio()).toHaveLength(2);

  ws.say({ type: "input_audio_buffer.speech_started", audio_start_ms: 0, item_id: "item_1" });
  ws.say({ type: "conversation.item.input_audio_transcription.delta", item_id: "item_1", text: "hola", delta: "hola" });
  const completed = { type: "conversation.item.input_audio_transcription.completed", item_id: "item_1", transcript: "Hola.", language: "es-ES", start_ms: 0, end_ms: 800, words: [] };
  ws.say(completed);
  ws.say({ type: "input_audio_buffer.speech_stopped", audio_end_ms: 900, item_id: "item_1" });
  ws.say({ type: "error", error: { code: "session_started", message: "Too late." } });
  expect(seen.partial).toEqual(["hola"]);
  expect(seen.final).toEqual([["Hola.", completed]]);
  expect(seen.speech).toEqual([true, false]);
  expect(seen.error).toEqual([{ code: "session_started", message: "Too late." }]);

  d.stop();
  expect(mic.stopped).toBe(1);
  expect(ws.messages().at(-1)).toEqual({ type: "session.close" });
  mic.chunk!(new ArrayBuffer(3200)); // the worklet's last frame, posted as it was stopped
  expect(ws.sent.at(-1)).toEqual(JSON.stringify({ type: "session.close" }));
  ws.say({ type: "conversation.item.input_audio_transcription.completed", transcript: "Adiós." });
  ws.closed();
  expect(seen.final.map(([t]) => t)).toEqual(["Hola.", "Adiós."]);
  expect(seen.end).toBe(1);
  d.stop();
  expect(seen.end).toBe(1);
});

test("saywhat ending the stream ends the dictation once, and frees the microphone", async () => {
  const { on, seen } = handlers();
  await source().start({}, on);
  const ws = sockets[0]!;
  ws.open();
  expect(ws.messages()).toEqual([{ type: "session.update", session: { model: "nemotron" } }]);
  ws.say({ type: "error", error: { code: "model_unavailable", message: "Not up yet." } });
  ws.closed();
  ws.closed();
  expect(seen.error.map((e) => e.code)).toEqual(["model_unavailable"]);
  expect(seen.end).toBe(1);
  expect(mic.stopped).toBe(1);
});

test("a socket that never opens is unreachable", async () => {
  const { on, seen } = handlers();
  await source().start({}, on);
  sockets[0]!.closed();
  expect(seen.error.map((e) => e.code)).toEqual(["unreachable"]);
  expect(seen.end).toBe(1);
});

test("stopped before the socket opens: what was said is still sent, then session.close", async () => {
  const { on, seen } = handlers();
  const d = await source().start({}, on);
  mic.chunk!(new ArrayBuffer(3200));
  d.stop();
  const ws = sockets[0]!;
  ws.open();
  expect(ws.audio()).toHaveLength(1);
  expect(ws.messages().at(-1)).toEqual({ type: "session.close" });
  ws.closed();
  expect(seen.error).toEqual([]);
  expect(seen.end).toBe(1);
});

test("connect is called for each dictation and gives the url and subprotocols", async () => {
  let n = 0;
  const s = source(() => ({ url: `wss://example.test/v1/realtime?ticket=t${++n}`, protocols: [tokenProtocol("sm_x")] }));
  await s.start({}, handlers().on);
  await s.start({}, handlers().on);
  expect(sockets.map((w) => w.url)).toEqual(["wss://example.test/v1/realtime?ticket=t1", "wss://example.test/v1/realtime?ticket=t2"]);
  expect(sockets[0]!.protocols).toEqual(["saywhat", "saywhat.token.sm_x"]);
});

test("start rejects when connect fails, and frees the microphone", async () => {
  const { on, seen } = handlers();
  const s = source(() => {
    throw new Error("no ticket");
  });
  await expect(s.start({}, on)).rejects.toMatchObject({ code: "unreachable" });
  await Bun.sleep(0);
  expect(mic.stopped).toBe(1);
  expect(seen.end).toBe(0);
});

test("start rejects with mic_denied or no_mic", async () => {
  mic.fail = "NotAllowedError";
  await expect(source().start({}, handlers().on)).rejects.toMatchObject({ code: "mic_denied" });
  mic.fail = "NotFoundError";
  await expect(source().start({}, handlers().on)).rejects.toMatchObject({ code: "no_mic" });
  await Bun.sleep(0);
  expect(sockets).toHaveLength(0);
});
