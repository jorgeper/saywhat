import { expect, test } from "bun:test";
import { pcmOf, Vad, wav } from "../src/audio.ts";
import { readSettings } from "../src/config.ts";
import { nextPartial } from "../src/engines/nemo.ts";
import { Tickets } from "../src/tickets.ts";

test("with no config there is one model, Nemotron through nemo-speech, and the stream is on 8093", () => {
  const s = readSettings({}, {});
  expect(s.models).toEqual([{ name: "nemotron", engine: "nemo-speech", settings: {} }]);
  expect(s.defaultModel).toBe("nemotron");
  expect(s.stream).toEqual({ port: 8093, maxSessions: 8, maxSessionSeconds: 1800, idleSeconds: 60, endpointingMs: 800 });
});

test("models are read with their settings, the default by name, and the port from the environment", () => {
  const s = readSettings(
    { stream: { max_sessions: 2 }, models: { default: "voxtral", nemotron: { engine: "nemo-speech", url: "http://127.0.0.1:9000" }, voxtral: { engine: "vllm" } } },
    { SAYWHAT_STREAM_PORT: "9100" },
  );
  expect(s.defaultModel).toBe("voxtral");
  expect(s.models[0]).toEqual({ name: "nemotron", engine: "nemo-speech", settings: { url: "http://127.0.0.1:9000" } });
  expect(s.stream).toMatchObject({ port: 9100, maxSessions: 2 });
});

test("a config that is wrong says what is wrong", () => {
  expect(() => readSettings({ models: { default: "nope", a: { engine: "x" } } }, {})).toThrow(/not one of the models/);
  expect(() => readSettings({ models: { a: { url: "x" } } }, {})).toThrow(/needs an engine/);
  expect(() => readSettings({ models: { default: "a" } }, {})).toThrow(/lists no model/);
  expect(() => readSettings({ stream: { porte: 1 } }, {})).toThrow(/\[stream\]/);
  expect(() => readSettings({}, { SAYWHAT_STREAM_PORT: "x" })).toThrow(/SAYWHAT_STREAM_PORT/);
});

test("a ticket works once, and not after half a minute", () => {
  let now = 0;
  const t = new Tickets(() => now);
  const a = t.issue({ as: "ada" });
  expect(t.take(a.ticket)).toEqual({ as: "ada" });
  expect(t.take(a.ticket)).toBeNull();
  const b = t.issue({ as: "ada" });
  now += 30_001;
  expect(t.take(b.ticket)).toBeNull();
  expect(t.take("made up")).toBeNull();
});

test("a partial from nemo-speech is the last one grown, or the whole new one when it starts like it", () => {
  expect(nextPartial("", "Hola")).toBe("Hola");
  expect(nextPartial("Hola", " qué")).toBe("Hola qué");
  expect(nextPartial("Remi", "nd")).toBe("Remind");
  expect(nextPartial("Hola qué", "Hola, qué tal")).toBe("Hola, qué tal");
  expect(nextPartial("Hola", "Hola")).toBe("Hola");
});

test("a WAV file's audio is read, and one that is not 16 kHz mono PCM16 is refused", () => {
  const pcm = new Uint8Array([1, 0, 2, 0, 3, 0]);
  expect([...pcmOf(wav(pcm))]).toEqual([...pcm]);
  expect([...pcmOf(pcm)]).toEqual([...pcm]);
  const stereo = wav(pcm);
  new DataView(stereo.buffer).setUint16(22, 2, true);
  expect(() => pcmOf(stereo)).toThrow(/2 channel/);
});

test("the voice detector hears speech start and stop, and not silence", () => {
  const vad = new Vad(300);
  const silence = new Uint8Array(32_000);
  const tone = new Uint8Array(32_000);
  const v = new DataView(tone.buffer);
  for (let i = 0; i < 16_000; i++) v.setInt16(i * 2, Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / 16_000)), true);
  expect(vad.push(silence)).toEqual([]);
  const started = vad.push(tone);
  expect(started).toEqual([{ type: "speech_started", at: 1 }]);
  const stopped = vad.push(silence);
  expect(stopped).toEqual([{ type: "speech_stopped", at: 2 }]);
});
