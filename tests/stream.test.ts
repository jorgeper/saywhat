import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkApi, type Opened, open } from "spacemonkey";
import { def, makeDef } from "../src/app.ts";
import type { BackendEvent, Engine, StreamOptions } from "../src/engine.ts";
import type { Ticket } from "../src/methods.ts";

// The stream is tried over a real socket, against a fake engine that records what it is sent and says what the
// test tells it to.

type Opening = { model: string; options: StreamOptions; audio: number; commits: number; clears: number; closed: boolean; say: (e: BackendEvent) => void };
let openings: Opening[];
let ready: boolean;
let detected: (string | null)[];
let detectedBytes: number[];

const fake: Engine = (name) => ({
  name,
  engine: "fake",
  ready: () => ready,
  start: async () => {},
  stop: () => {},
  open(options, on) {
    const o: Opening = { model: name, options, audio: 0, commits: 0, clears: 0, closed: false, say: on };
    openings.push(o);
    return {
      audio: (pcm) => void (o.audio += pcm.byteLength),
      commit: () => void o.commits++,
      clear: () => void o.clears++,
      close: () => void (o.closed = true),
    };
  },
  detectLanguage: async (pcm) => {
    detectedBytes.push(pcm.byteLength);
    return detected.shift() ?? null;
  },
});

let home: string;
let app: Opened;
let port: number;

beforeEach(async () => {
  openings = [];
  ready = true;
  detected = [];
  detectedBytes = [];
  home = mkdtempSync(join(tmpdir(), "saywhat-"));
  await Bun.write(join(home, "config.toml"), '[models]\ndefault = "small"\n[models.small]\nengine = "fake"\n[models.big]\nengine = "fake"\n');
  const d = makeDef({ engines: { fake }, streamPort: 0 });
  app = await open(d, home);
  port = d.stream()!.port;
});
afterEach(() => {
  app.stop();
  rmSync(home, { recursive: true, force: true });
});

const owner = { kind: "owner" } as const;

/** Opens a stream with a fresh ticket and gathers what it is told. */
async function connect(query = ""): Promise<{ ws: WebSocket; events: any[]; next: (type: string) => Promise<any>; closed: Promise<number> }> {
  const t = (await app.core.call(owner, "stream.ticket", {})) as Ticket;
  const ws = new WebSocket(`ws://127.0.0.1:${port}${t.path}?ticket=${t.ticket}${query}`);
  const events: any[] = [];
  const waiting: { type: string; resolve: (e: any) => void }[] = [];
  let seen = 0;
  const closed = new Promise<number>((r) => (ws.onclose = (e) => r(e.code)));
  ws.onmessage = (m) => {
    const e = JSON.parse(String(m.data));
    events.push(e);
    const i = waiting.findIndex((w) => w.type === e.type);
    if (i >= 0) waiting.splice(i, 1)[0]!.resolve(e);
  };
  const next = (type: string) =>
    new Promise<any>((resolve) => {
      const found = events.slice(seen).find((e) => e.type === type);
      if (found) {
        seen = events.indexOf(found) + 1;
        resolve(found);
      } else waiting.push({ type, resolve: (e) => ((seen = events.indexOf(e) + 1), resolve(e)) });
    });
  await new Promise((r) => (ws.onopen = r));
  return { ws, events, next, closed };
}

const second = new Uint8Array(32_000);
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(5);
};

test("a stream needs a ticket or a token, and a ticket works once", async () => {
  expect((await fetch(`http://127.0.0.1:${port}/v1/realtime`, { headers: { upgrade: "websocket" } })).status).toBe(401);
  const t = (await app.core.call(owner, "stream.ticket", {})) as Ticket;
  const first = new WebSocket(`ws://127.0.0.1:${port}/v1/realtime?ticket=${t.ticket}`);
  await new Promise((r) => (first.onopen = r));
  first.close();
  const again = await fetch(`http://127.0.0.1:${port}/v1/realtime?ticket=${t.ticket}`, { headers: { upgrade: "websocket" } });
  expect(again.status).toBe(401);
  const funnel = await fetch(`http://127.0.0.1:${port}/health`, { headers: { "tailscale-funnel-request": "1" } });
  expect(funnel.status).toBe(403);
});

test("an agent's access token opens a stream; a wrong one does not", async () => {
  const { token } = (await app.core.call(owner, "token.create", { name: "daemon" })) as { token: string };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/realtime`, { headers: { authorization: `Bearer ${token}` } } as never);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  ws.close();
  const wrong = await fetch(`http://127.0.0.1:${port}/v1/realtime`, { headers: { upgrade: "websocket", authorization: "Bearer nope" } });
  expect(wrong.status).toBe(401);
});

test("a browser may give its token as a subprotocol, and only \"saywhat\" is answered", async () => {
  const { token } = (await app.core.call(owner, "token.create", { name: "demo" })) as { token: string };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/realtime`, [`saywhat.token.${token}`, "saywhat"]);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  expect(ws.protocol).toBe("saywhat");
  ws.close();
  const ask = (protocols: string) => fetch(`http://127.0.0.1:${port}/v1/realtime`, { headers: { upgrade: "websocket", "sec-websocket-protocol": protocols } });
  expect((await ask("saywhat, saywhat.token.sm_nope")).status).toBe(401);
  expect((await ask("saywhat, saywhat.token.")).status).toBe(401);
  expect((await ask(`saywhat.token.${token}`)).status).toBe(400);
});

test("the session starts on the default model, and a client may pick another before its audio", async () => {
  const s = await connect();
  expect((await s.next("session.created")).session).toMatchObject({ model: "small", models: ["small", "big"], language: "auto", sample_rate: 16000 });
  s.ws.send(JSON.stringify({ type: "session.update", session: { model: "huge" } }));
  expect((await s.next("error")).error.code).toBe("unknown_model");
  s.ws.send(JSON.stringify({ type: "session.update", session: { model: "big", language: "es", endpointing_ms: 500 } }));
  expect((await s.next("session.updated")).session).toMatchObject({ model: "big", language: "es", endpointing_ms: 500 });
  s.ws.send(second);
  await until(() => openings.length > 0);
  expect(openings[0]).toMatchObject({ model: "big", options: { language: "es", endpointingMs: 500 }, audio: 32_000 });
  s.ws.send(JSON.stringify({ type: "session.update", session: { language: "en" } }));
  expect((await s.next("error")).error.code).toBe("session_started");
  s.ws.close();
});

test("the model and language may be given in the address", async () => {
  const s = await connect("&model=big&language=en");
  expect((await s.next("session.updated")).session).toMatchObject({ model: "big", language: "en" });
  s.ws.close();
});

test("partials and finals come back with item ids, times from the session's start and the language", async () => {
  const s = await connect();
  s.ws.send(second);
  s.ws.send(second);
  await until(() => openings[0]?.audio === 64_000);
  const b = openings[0]!;
  b.say({ type: "partial", text: "hola" });
  b.say({ type: "partial", text: "hola qué" });
  b.say({ type: "partial", text: "Hola, qué" });
  expect(await s.next("conversation.item.input_audio_transcription.delta")).toMatchObject({ item_id: "item_1", delta: "hola", text: "hola" });
  expect(await s.next("conversation.item.input_audio_transcription.delta")).toMatchObject({ delta: " qué", text: "hola qué" });
  expect(await s.next("conversation.item.input_audio_transcription.delta")).toMatchObject({ delta: null, text: "Hola, qué" });
  detected = ["es-ES"];
  b.say({ type: "final", text: "Hola, qué tal", words: [{ word: "Hola,", start: 0.5, end: 0.8, confidence: 1 }, { word: "tal", start: 1.2, end: 1.5 }], audioEnd: 1.6 });
  const done = await s.next("conversation.item.input_audio_transcription.completed");
  expect(done).toMatchObject({ item_id: "item_1", transcript: "Hola, qué tal", language: "es-ES", start_ms: 500, end_ms: 1600 });
  expect(done.words).toEqual([{ word: "Hola,", start_ms: 500, end_ms: 800, confidence: 1 }, { word: "tal", start_ms: 1200, end_ms: 1500 }]);
  // The language is told from at least 1.5 s of audio ending where the utterance does.
  expect(detectedBytes[0]).toBe(1.5 * 32_000);

  // An empty final is not passed on; the next utterance is item_2, and keeps the language when it cannot be told.
  b.say({ type: "final", text: "", words: [], audioEnd: 1.7 });
  b.say({ type: "partial", text: "bien" });
  expect((await s.next("conversation.item.input_audio_transcription.delta")).item_id).toBe("item_2");
  b.say({ type: "final", text: "bien", words: [{ word: "bien", start: 1.8, end: 1.9 }], audioEnd: 2 });
  expect(await s.next("conversation.item.input_audio_transcription.completed")).toMatchObject({ item_id: "item_2", language: "es-ES" });
  expect(s.events.filter((e) => e.type.endsWith(".completed"))).toHaveLength(2);
  s.ws.close();
});

test("after a commit the backend's time starts again, and the session's goes on", async () => {
  const s = await connect("&language=en");
  s.ws.send(second);
  s.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
  s.ws.send(second);
  await until(() => openings[0]?.audio === 64_000);
  const b = openings[0]!;
  expect(b.commits).toBe(1);
  b.say({ type: "final", text: "one", words: [{ word: "one", start: 0.2, end: 0.4 }], audioEnd: 1 });
  b.say({ type: "committed" });
  b.say({ type: "final", text: "two", words: [{ word: "two", start: 0.2, end: 0.4 }], audioEnd: 0.9 });
  const one = await s.next("conversation.item.input_audio_transcription.completed");
  await s.next("input_audio_buffer.committed");
  const two = await s.next("conversation.item.input_audio_transcription.completed");
  expect(one).toMatchObject({ transcript: "one", language: "en", start_ms: 200, end_ms: 1000 });
  expect(two).toMatchObject({ transcript: "two", language: "en", start_ms: 1200, end_ms: 1900 });
  expect(two.words[0]).toMatchObject({ start_ms: 1200, end_ms: 1400 });
  expect(detectedBytes).toEqual([]);
  s.ws.close();
});

test("a sample split between two messages is put back together", async () => {
  const s = await connect();
  s.ws.send(new Uint8Array(3));
  s.ws.send(new Uint8Array(1));
  await until(() => openings[0]?.audio === 4);
  expect(openings[0]!.audio).toBe(4);
  s.ws.close();
});

test("session.close waits for the last final, then closes", async () => {
  const s = await connect();
  s.ws.send(second);
  s.ws.send(JSON.stringify({ type: "session.close" }));
  await until(() => openings[0]?.commits === 1);
  const b = openings[0]!;
  b.say({ type: "final", text: "last words", words: [], audioEnd: 1 });
  b.say({ type: "committed" });
  expect(await s.closed).toBe(1000);
  expect(s.events.map((e) => e.type)).toContain("conversation.item.input_audio_transcription.completed");
  expect(b.closed).toBe(true);
});

test("a model that is not ready is said, and the stream closes", async () => {
  ready = false;
  const s = await connect();
  s.ws.send(second);
  expect((await s.next("error")).error.code).toBe("model_unavailable");
  await s.closed;
  expect(openings).toHaveLength(0);
});

test("a backend that fails ends the stream", async () => {
  const s = await connect();
  s.ws.send(second);
  await until(() => openings.length > 0);
  openings[0]!.say({ type: "error", message: "gone", fatal: true });
  expect((await s.next("error")).error).toEqual({ code: "model_error", message: "gone" });
  expect(await s.closed).toBe(1011);
});

test("a backend that fails while the stream is closing still says so", async () => {
  const s = await connect();
  s.ws.send(second);
  s.ws.send(JSON.stringify({ type: "session.close" }));
  await until(() => openings[0]?.commits === 1);
  openings[0]!.say({ type: "error", message: "gone", fatal: true });
  expect((await s.next("error")).error.code).toBe("model_error");
  expect(await s.closed).toBe(1011);
});

test("models.list says which models there are and which is the default", async () => {
  expect(await app.core.call(owner, "models.list", {})).toEqual([
    { name: "small", engine: "fake", default: true, ready: true },
    { name: "big", engine: "fake", default: false, ready: true },
  ]);
});

// `api.json` is the API this app has given out. A method added, or a field that may be left out, is kept
// with `SPACEMONKEY_API=write bun test`; anything that would stop a caller working fails here, and is kept
// only with `SPACEMONKEY_API=break bun test`, when it is meant.
test("the API only grows: whatever was written against it still works", () => {
  expect(checkApi(def, join(import.meta.dir, "..", "api.json"))).toEqual([]);
});
