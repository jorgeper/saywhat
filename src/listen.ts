// `saywhat listen <file>`: streams a WAV (16-bit, 16 kHz, mono) or raw PCM16 file through the running saywhat, as
// fast as it would be spoken, and prints each final transcript as it comes. For trying a model from the shell.
import type { CommandIo } from "spacemonkey";
import { pcmOf } from "./audio.ts";
import type { Ticket } from "./methods.ts";

const USAGE = "Use it as: saywhat listen <file.wav|file.pcm> [--model <name>] [--language auto|en|es] [--fast] [--partials]";
const CHUNK = 3200; // 100 ms

export const listen = {
  about: "Stream an audio file (WAV 16 kHz mono, or raw PCM16) and print what is said in it.",
  async run(args: string[], io: CommandIo): Promise<number> {
    let file: string | undefined;
    let model: string | undefined;
    let language: string | undefined;
    let fast = false;
    let partials = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--model") model = args[++i];
      else if (a === "--language") language = args[++i];
      else if (a === "--fast") fast = true;
      else if (a === "--partials") partials = true;
      else if (!a.startsWith("--") && file === undefined) file = a;
      else return io.err(USAGE), 2;
    }
    if (file === undefined || (model === undefined && args.includes("--model")) || (language === undefined && args.includes("--language"))) return io.err(USAGE), 2;
    let pcm: Uint8Array<ArrayBuffer>;
    try {
      pcm = pcmOf(new Uint8Array(await Bun.file(file).arrayBuffer()));
    } catch (e) {
      io.err((e as Error).message.startsWith("ENOENT") ? `There is no file ${file}.` : (e as Error).message);
      return 1;
    }
    const t = await io.call<Ticket>("stream.ticket");
    const ws = new WebSocket(`ws://127.0.0.1:${t.port}${t.path}?ticket=${encodeURIComponent(t.ticket)}`);
    ws.binaryType = "arraybuffer";
    const done = Promise.withResolvers<number>();
    let failed = false;
    ws.onmessage = (m) => {
      const e = JSON.parse(String(m.data));
      if (e.type === "conversation.item.input_audio_transcription.completed") io.out(`[${e.language ?? "?"} ${(e.start_ms / 1000).toFixed(1)}-${(e.end_ms / 1000).toFixed(1)}s] ${e.transcript}`);
      else if (partials && e.type === "conversation.item.input_audio_transcription.delta") io.err(`  … ${e.text}`);
      else if (e.type === "error") {
        failed = true;
        io.err(`${e.error.code}: ${e.error.message}`);
      }
    };
    ws.onclose = () => done.resolve(failed ? 1 : 0);
    ws.onerror = () => {
      failed = true;
      io.err("The stream could not be opened.");
    };
    ws.onopen = async () => {
      if (model !== undefined || language !== undefined) ws.send(JSON.stringify({ type: "session.update", session: { model, language } }));
      for (let at = 0; at < pcm.byteLength && ws.readyState === WebSocket.OPEN; at += CHUNK) {
        ws.send(pcm.subarray(at, at + CHUNK));
        if (!fast) await Bun.sleep(100);
      }
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "session.close" }));
    };
    return done.promise;
  },
};
