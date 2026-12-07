// The "nemo-speech" engine: NVIDIA's NeMo-Speech.cpp server (`nemo-speech serve`) running a streaming model such
// as Nemotron 3.5 ASR Streaming. saywhat speaks its realtime WebSocket for audio and asks its REST endpoint which
// language a finished utterance was in, since the realtime events do not say. With `launch` (the default)
// saywhat starts the server itself, on 127.0.0.1, with a key made for that run, and starts it again if it dies.
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { BackendEvent, BackendStream, Engine, EngineContext, Model, StreamOptions, Word } from "../engine.ts";
import { wav } from "../audio.ts";
import { alive, programOf } from "../procs.ts";

const Settings = z
  .object({
    url: z.url({ protocol: /^https?$/ }).default("http://127.0.0.1:8090"),
    launch: z.boolean().default(true),
    command: z.string().min(1).default("nemo-speech"),
    asr_model: z.string().min(1).default("nemotron-3.5"),
    args: z.array(z.string()).default([]),
    api_key_env: z.string().min(1).optional(),
    detect_language: z.boolean().default(true),
    start_timeout_seconds: z.number().min(5).max(1800).default(180),
  })
  .strict();
type Settings = z.infer<typeof Settings>;

const REALTIME = "/v1/audio/transcriptions/realtime";
const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** How much audio a stream keeps while its socket opens: past this the client is sending faster than real time. */
const MAX_PENDING_BYTES = 32_000 * 30;
const DETECT_TIMEOUT_MS = 5_000;
/** How long a server left from an earlier run has to let go of its port. */
const LEFTOVER_STOP_MS = 10_000;

export const nemoSpeech: Engine = (name, raw, ctx) => {
  const parsed = Settings.safeParse(raw);
  if (!parsed.success) throw new Error(`models.${name}: ${z.prettifyError(parsed.error)}`);
  const s = parsed.data;
  const url = new URL(s.url);
  const base = url.origin;
  if (s.launch && !LOCAL.has(url.hostname)) throw new Error(`models.${name}: with launch = true the url must be on 127.0.0.1.`);
  let key: string | undefined;
  if (!s.launch && s.api_key_env !== undefined) {
    key = process.env[s.api_key_env];
    if (!key) throw new Error(`models.${name}: the environment variable ${s.api_key_env} is not set.`);
  }
  const server = s.launch ? new Server(name, s, base, ctx) : null;
  if (server) key = server.key;
  const auth = (): Record<string, string> => (key === undefined ? {} : { authorization: `Bearer ${key}` });

  return {
    name,
    engine: "nemo-speech",
    ready: () => (server ? server.up : true),
    start: async () => {
      if (server) await server.start();
      else if (!(await answers(`${base}/ready`))) ctx.log("model not answering", { model: name, url: base });
    },
    stop: () => server?.stop(),
    open: (options, on) => new NemoStream(`${base.replace(/^http/, "ws")}${REALTIME}`, auth(), options, on),
    detectLanguage: s.detect_language ? (pcm) => detect(base, auth(), pcm, ctx, name) : undefined,
  } satisfies Model;
};

async function answers(address: string): Promise<boolean> {
  try {
    return (await fetch(address, { signal: AbortSignal.timeout(2_000) })).ok;
  } catch {
    return false;
  }
}

/** Asks the REST endpoint for the language of a stretch of audio. */
async function detect(base: string, auth: Record<string, string>, pcm: Uint8Array<ArrayBuffer>, ctx: EngineContext, name: string): Promise<string | null> {
  const form = new FormData();
  form.append("file", new Blob([wav(pcm)], { type: "audio/wav" }), "utterance.wav");
  form.append("response_format", "verbose_json");
  form.append("language", "auto");
  try {
    const res = await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", headers: auth, body: form, signal: AbortSignal.timeout(DETECT_TIMEOUT_MS) });
    if (!res.ok) {
      ctx.log("language detection failed", { model: name, status: res.status });
      return null;
    }
    const body = (await res.json()) as { language?: unknown };
    // "auto" is nemo-speech saying it could not tell.
    return typeof body.language === "string" && body.language !== "" && body.language !== "auto" ? body.language : null;
  } catch (e) {
    ctx.log("language detection failed", { model: name, error: e });
    return null;
  }
}

type Raw = { type?: string; delta?: string; transcript?: string; audio_processed?: number; words?: Word[]; error?: { message?: string } };

/** One realtime socket to nemo-speech, as a `BackendStream`. */
class NemoStream implements BackendStream {
  private ws: WebSocket;
  private pending: (Uint8Array<ArrayBuffer> | string)[] = [];
  private pendingBytes = 0;
  private open = false;
  private closed = false;
  private partial = "";

  constructor(
    address: string,
    headers: Record<string, string>,
    options: StreamOptions,
    private on: (event: BackendEvent) => void,
  ) {
    // Bun's WebSocket takes headers; the key goes there, never in the address.
    this.ws = new WebSocket(address, { headers } as unknown as string[]);
    this.ws.binaryType = "arraybuffer";
    this.send(JSON.stringify({ type: "session.update", session: { language: options.language, sample_rate: 16000, word_timestamps: true, endpointing_ms: options.endpointingMs } }));
    this.ws.onopen = () => {
      this.open = true;
      for (const m of this.pending) this.ws.send(m);
      this.pending = [];
      this.pendingBytes = 0;
    };
    this.ws.onmessage = (m) => this.read(m.data);
    this.ws.onerror = () => this.fail("The model's server could not be reached.");
    this.ws.onclose = (e) => this.fail(`The model's server closed the stream (${e.code}${e.reason ? `: ${e.reason}` : ""}).`);
  }

  audio(pcm: Uint8Array<ArrayBuffer>): void {
    if (!this.open && this.pendingBytes + pcm.byteLength > MAX_PENDING_BYTES) return this.fail("The model's server is not ready for audio yet.");
    this.pendingBytes += pcm.byteLength;
    this.send(pcm);
  }
  commit(): void {
    this.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
  }
  clear(): void {
    this.partial = "";
    this.send(JSON.stringify({ type: "input_audio_buffer.clear" }));
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ws.close(1000);
  }

  private send(m: Uint8Array<ArrayBuffer> | string): void {
    if (this.closed) return;
    if (this.open) this.ws.send(m);
    else this.pending.push(m);
  }

  private fail(message: string): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // already gone
    }
    this.on({ type: "error", message, fatal: true });
  }

  private read(data: unknown): void {
    if (this.closed || typeof data !== "string") return;
    let m: Raw;
    try {
      m = JSON.parse(data) as Raw;
    } catch {
      return;
    }
    switch (m.type) {
      case "conversation.item.input_audio_transcription.delta":
        this.partial = nextPartial(this.partial, m.delta ?? "");
        this.on({ type: "partial", text: this.partial });
        break;
      case "conversation.item.input_audio_transcription.completed":
        this.partial = "";
        this.on({ type: "final", text: (m.transcript ?? "").trim(), words: Array.isArray(m.words) ? m.words : [], audioEnd: m.audio_processed ?? 0 });
        break;
      case "input_audio_buffer.committed":
        this.on({ type: "committed" });
        break;
      case "input_audio_buffer.cleared":
        this.on({ type: "cleared" });
        break;
      case "error":
        this.on({ type: "error", message: m.error?.message ?? "The model's server reported an error.", fatal: false });
        break;
    }
  }
}

/**
 * The partial after a delta. nemo-speech sends what extends the last partial, or the whole new partial when the
 * model changed its mind, and does not say which: a delta that begins with the start of the current partial (at
 * least a few letters of it) is taken to be the whole new one.
 */
export function nextPartial(current: string, delta: string): string {
  if (current === "") return delta;
  let common = 0;
  while (common < current.length && common < delta.length && current[common] === delta[common]) common++;
  return common === current.length || common >= 3 ? delta : current + delta;
}

/** nemo-speech as a child of saywhat. */
class Server {
  readonly key = randomBytes(24).toString("base64url");
  up = false;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private stopping = false;
  private backoff = 1_000;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly logFile: string;
  /** The pid of the server this saywhat started, while it runs: how the next saywhat knows one left behind. */
  private readonly pidFile: string;

  constructor(
    private name: string,
    private s: Settings,
    private base: string,
    private ctx: EngineContext,
  ) {
    this.logFile = join(ctx.logsDir, `${name}.log`);
    this.pidFile = join(ctx.stateDir, `${name}.pid`);
  }

  async start(): Promise<void> {
    if (await answers(`${this.base}/health`)) {
      // A saywhat that was killed hard leaves its nemo-speech running, still holding the port. That one is ours
      // to stop; anything else there is not.
      if (!(await this.stopLeftover())) {
        throw new Error(`Something already answers at ${this.base}, where saywhat would start ${this.name}'s server. Stop it, or set launch = false for that model.`);
      }
    }
    try {
      await this.spawn();
    } catch (e) {
      this.stop();
      throw e;
    }
  }

  stop(): void {
    this.stopping = true;
    this.up = false;
    clearTimeout(this.retry);
    const proc = this.proc;
    proc?.kill();
    if (proc) this.forget(proc.pid);
  }

  /**
   * Stops the server an earlier saywhat started and left running, as its pid file names it: only when that pid
   * is alive and runs nemo-speech, and only until the port is free. Whether it did.
   */
  private async stopLeftover(): Promise<boolean> {
    let pid: number;
    try {
      pid = Number(readFileSync(this.pidFile, "utf8").trim());
    } catch {
      return false;
    }
    if (!Number.isInteger(pid) || pid <= 0 || !alive(pid) || programOf(pid) !== "nemo-speech") return false;
    this.ctx.log("model server left from an earlier run, stopping it", { model: this.name, pid });
    try {
      process.kill(pid);
    } catch {
      return false;
    }
    const until = Date.now() + LEFTOVER_STOP_MS;
    while (Date.now() < until) {
      if (!(await answers(`${this.base}/health`))) {
        this.forget(pid);
        return true;
      }
      await Bun.sleep(250);
    }
    return false;
  }

  /** Removes the pid file when it still names `pid`. */
  private forget(pid: number): void {
    try {
      if (readFileSync(this.pidFile, "utf8").trim() === String(pid)) rmSync(this.pidFile, { force: true });
    } catch {
      // no file: nothing to forget
    }
  }

  /** Starts the server again after a wait that doubles each time, up to half a minute, until it is ready. */
  private restart(): void {
    if (this.stopping) return;
    clearTimeout(this.retry);
    this.ctx.log("model server restarting", { model: this.name, inMs: this.backoff });
    this.retry = setTimeout(() => {
      this.spawn().catch((e) => {
        this.ctx.log("model server did not restart", { model: this.name, error: e });
        this.restart();
      });
    }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 30_000);
  }

  private async spawn(): Promise<void> {
    const url = new URL(this.base);
    const command = findCommand(this.s.command);
    const args = [command, "serve", "--host", "127.0.0.1", "--port", url.port || "80", "--asr-model", this.s.asr_model, "--read-timeout", "600", "--asr.endpointing.enable=true", ...this.s.args];
    const fd = openSync(this.logFile, "a");
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(args, { stdin: "ignore", stdout: fd, stderr: fd, env: { ...process.env, NEMO_SPEECH_HTTP_API_KEY: this.key }, windowsHide: true });
    } catch (e) {
      throw new Error(`Could not run ${this.s.command}: ${(e as Error).message}. Is NeMo-Speech.cpp installed and on the PATH?`);
    } finally {
      closeSync(fd);
    }
    this.proc = proc;
    writeFileSync(this.pidFile, String(proc.pid));
    this.ctx.log("model server starting", { model: this.name, pid: proc.pid, command: args.join(" ") });
    let exited = false;
    void proc.exited.then((code) => {
      exited = true;
      this.forget(proc.pid);
      if (this.proc !== proc) return;
      const wasUp = this.up;
      this.up = false;
      this.proc = null;
      if (this.stopping) return;
      this.ctx.log("model server stopped", { model: this.name, code });
      // One that dies before it is ready is reported by the wait below.
      if (wasUp) this.restart();
    });
    const until = Date.now() + this.s.start_timeout_seconds * 1000;
    while (Date.now() < until) {
      if (exited || this.stopping) break;
      if (await answers(`${this.base}/ready`)) {
        this.up = true;
        this.backoff = 1_000;
        this.ctx.log("model server ready", { model: this.name });
        return;
      }
      await Bun.sleep(250);
    }
    if (this.proc === proc) this.proc = null;
    if (!exited) proc.kill();
    throw new Error(`${this.name}'s server (${this.s.command}) did not become ready; its output is in ${this.logFile}.`);
  }
}

/** The program to run: as named when it is on the PATH, else where the NeMo-Speech.cpp installer puts it. */
function findCommand(command: string): string {
  const found = Bun.which(command);
  if (found) return found;
  const local = process.env.LOCALAPPDATA;
  if (process.platform === "win32" && local && command === "nemo-speech") {
    const installed = join(local, "Programs", "NeMoSpeech", "bin", "nemo-speech.exe");
    if (existsSync(installed)) return installed;
  }
  return command;
}
