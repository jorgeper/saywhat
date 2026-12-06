// The audio stream: a WebSocket on its own port of 127.0.0.1, since spacemonkey's ports open no WebSocket of an
// app's. A client sends PCM16 16 kHz mono audio and gets back what was said, as partial and final transcripts,
// whatever model runs underneath. The protocol is in the README; its names follow OpenAI's Realtime API.
import type { Server, ServerWebSocket } from "bun";
import type { BackendEvent, BackendStream, Model, Word } from "./engine.ts";
import { BYTES_PER_SECOND, SAMPLE_RATE, Vad, type VadEvent } from "./audio.ts";
import type { Holder, Tickets } from "./tickets.ts";

export const PATH = "/v1/realtime";
/** The subprotocol saywhat answers with, and the prefix of one that carries an access token from a browser. */
export const PROTOCOL = "saywhat";
const TOKEN_PROTOCOL = "saywhat.token.";
const LANGUAGE = /^(auto|[a-z]{2,3}(-[A-Za-z]{2,4})?)$/;
/** Audio kept for telling an utterance's language. */
const KEEP_SECONDS = 60;
/** The least audio sent to tell a language: a short utterance is heard with what came before it. */
const MIN_DETECT_SECONDS = 1.5;
const MAX_DETECT_SECONDS = 30;
/** The audio heard again when an utterance alone does not tell its language. */
const WIDE_DETECT_SECONDS = 15;
const CLOSE_WAIT_MS = 5_000;

/** The models saywhat offers, by name, and which is the default. */
export class Models {
  readonly byName: Map<string, Model>;
  constructor(
    list: Model[],
    readonly defaultName: string,
  ) {
    this.byName = new Map(list.map((m) => [m.name, m]));
  }
  get(name: string): Model | undefined {
    return this.byName.get(name);
  }
  list(): Model[] {
    return [...this.byName.values()];
  }
}

export type StreamOptions = {
  /** 0 for any free port (tests). */
  port: number;
  models: Models;
  tickets: Tickets;
  /** Who a bearer token is, or null when it is no one's. */
  authorize: (token: string) => Holder | null;
  log: (msg: string, fields?: Record<string, unknown>) => void;
  maxSessions: number;
  maxSessionSeconds: number;
  idleSeconds: number;
  endpointingMs: number;
};

export type Stream = { port: number; sessions(): number; stop(): void };

type Data = { holder: Holder; model: string | null; language: string | null; session?: Session };

/** Starts the stream server on 127.0.0.1. */
export function startStream(o: StreamOptions): Stream {
  const open = new Set<Session>();
  let count = 0;
  const server: Server<Data> = Bun.serve<Data>({
    hostname: "127.0.0.1",
    port: o.port,
    fetch(req, srv) {
      // Tailscale Funnel would put this on the public internet. Never.
      if (req.headers.has("tailscale-funnel-request")) return text(403, "Not served over Tailscale Funnel.");
      const url = new URL(req.url);
      if (url.pathname === "/health") {
        const models = Object.fromEntries(o.models.list().map((m) => [m.name, m.ready() ? "ready" : "starting"]));
        const ok = o.models.get(o.models.defaultName)?.ready() ?? false;
        return Response.json({ ok, models, sessions: open.size }, { status: ok ? 200 : 503 });
      }
      // Tailscale Serve may hand on `/v1/realtime` with its path or without it.
      if (url.pathname !== PATH && url.pathname !== "/") return text(404, "Not found.");
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return text(426, `Open ${PATH} as a WebSocket.`);
      // A browser cannot set headers on a WebSocket, but it can offer subprotocols: ["saywhat", "saywhat.token.<token>"].
      const offered = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim());
      const inProtocol = offered.find((p) => p.startsWith(TOKEN_PROTOCOL))?.slice(TOKEN_PROTOCOL.length);
      if (inProtocol !== undefined && !offered.includes(PROTOCOL)) return text(400, `Offer the subprotocol "${PROTOCOL}" beside the token.`);
      const ticket = url.searchParams.get("ticket");
      const bearer = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? inProtocol;
      const holder = ticket !== null ? o.tickets.take(ticket) : bearer ? o.authorize(bearer) : null;
      if (holder === null) return text(401, "A ticket (stream.ticket) or an access token is needed.");
      if (open.size >= o.maxSessions) return text(503, "Too many streams are open; try again later.");
      const data: Data = { holder, model: url.searchParams.get("model"), language: url.searchParams.get("language") };
      // Named here, or Bun would answer with the first one offered, which may be the token.
      const headers = offered.includes(PROTOCOL) ? { "sec-websocket-protocol": PROTOCOL } : undefined;
      return srv.upgrade(req, { data, headers }) ? undefined : text(400, "The WebSocket could not be opened.");
    },
    websocket: {
      maxPayloadLength: 1 << 20,
      idleTimeout: 0,
      open(ws) {
        const session = new Session(`sess_${++count}`, ws, o);
        ws.data.session = session;
        open.add(session);
        o.log("stream opened", { session: session.id, as: ws.data.holder.as });
      },
      message(ws, m) {
        ws.data.session?.message(m);
      },
      close(ws, code) {
        const s = ws.data.session;
        if (s === undefined) return;
        open.delete(s);
        s.closed();
        o.log("stream closed", { session: s.id, code, seconds: Math.round(s.seconds()) });
      },
    },
  });
  return {
    port: server.port!,
    sessions: () => open.size,
    stop() {
      for (const s of open) s.end(1001, "saywhat is stopping.");
      server.stop(true);
    },
  };
}

const text = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

type OutWord = { word: string; start_ms: number; end_ms: number; confidence?: number };

/** One client's stream: what it sent, the backend stream it feeds, and what it has been told. */
class Session {
  private model: Model;
  private language: string;
  private endpointingMs: number;
  private backend: BackendStream | null = null;
  private vad: Vad;
  /** Bytes of audio received in the whole session. */
  private sent = 0;
  /** Where in the session the backend's time 0 is, in bytes; it moves on at each commit. */
  private base = 0;
  /** The session's byte count at each commit or clear the backend has not yet done, oldest first. */
  private marks: number[] = [];
  /** Recent audio, for telling an utterance's language: chunks with where each starts, in bytes. */
  private kept: { at: number; pcm: Uint8Array }[] = [];
  /** Where the last final ended, in bytes. */
  private lastEnd = 0;
  private item = 1;
  private partial = "";
  private detected: string | null = null;
  /** Everything sent to the client goes through here, in order: a final waits for its language. */
  private queue: Promise<void> = Promise.resolve();
  private idle: ReturnType<typeof setTimeout> | undefined;
  private limit: ReturnType<typeof setTimeout>;
  private closing = false;
  private gone = false;

  constructor(
    readonly id: string,
    private ws: ServerWebSocket<Data>,
    private o: StreamOptions,
  ) {
    this.model = o.models.get(o.models.defaultName)!;
    this.language = "auto";
    this.endpointingMs = o.endpointingMs;
    this.vad = new Vad(this.endpointingMs);
    this.limit = setTimeout(() => this.fail("session_too_long", `A stream may last ${Math.round(o.maxSessionSeconds / 60)} minutes.`), o.maxSessionSeconds * 1000);
    this.touch();
    this.send({ type: "session.created", session: this.describe() });
    const { model, language } = ws.data;
    if (model !== null || language !== null) this.update({ ...(model !== null && { model }), ...(language !== null && { language }) });
  }

  seconds(): number {
    return this.sent / BYTES_PER_SECOND;
  }

  message(m: string | Buffer): void {
    if (this.gone || this.closing || this.finishing) return;
    this.touch();
    if (typeof m !== "string") return this.audio(new Uint8Array(m.buffer, m.byteOffset, m.byteLength));
    let event: { type?: unknown; session?: unknown; audio?: unknown };
    try {
      event = JSON.parse(m);
    } catch {
      return this.error("invalid_json", "A text message must be a JSON event.");
    }
    switch (event.type) {
      case "session.update":
        return this.update(event.session);
      case "input_audio_buffer.append": {
        if (typeof event.audio !== "string") return this.error("invalid_request", "input_audio_buffer.append needs audio, in base64.");
        return this.audio(new Uint8Array(Buffer.from(event.audio, "base64")));
      }
      case "input_audio_buffer.commit":
        return this.commit();
      case "input_audio_buffer.clear":
        return this.clear();
      case "session.close":
        return this.finish();
      default:
        return this.error("invalid_request", `Unknown event type ${JSON.stringify(event.type)}.`);
    }
  }

  /** The socket closed: the backend stream goes too. */
  closed(): void {
    this.gone = true;
    clearTimeout(this.idle);
    clearTimeout(this.limit);
    clearTimeout(this.finishTimer);
    this.backend?.close();
    this.backend = null;
  }

  /** Closes the socket once everything before has been sent; `reason` is short and plain (a close reason is at most 123 bytes). */
  end(code: number, reason: string): void {
    if (this.gone) return;
    this.closing = true;
    void this.queue.then(() => {
      try {
        this.ws.close(code, reason);
      } catch {
        // already closed
      }
    });
  }

  private describe() {
    return {
      id: this.id,
      model: this.model.name,
      models: this.o.models.list().map((m) => m.name),
      language: this.language,
      sample_rate: SAMPLE_RATE,
      format: "pcm16",
      endpointing_ms: this.endpointingMs,
    };
  }

  private update(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return this.error("invalid_request", "session.update needs a session object.");
    if (this.backend !== null) return this.error("session_started", "A session can only be changed before its first audio.");
    const s = raw as Record<string, unknown>;
    const model = s.model === undefined ? this.model : typeof s.model === "string" ? this.o.models.get(s.model) : undefined;
    if (model === undefined) return this.error("unknown_model", `There is no model ${JSON.stringify(s.model)}; there are ${this.describe().models.join(", ")}.`);
    if (s.language !== undefined && (typeof s.language !== "string" || !LANGUAGE.test(s.language))) {
      return this.error("invalid_request", 'language is "auto" or a code such as "en" or "es-ES".');
    }
    const ms = s.endpointing_ms;
    if (ms !== undefined && (typeof ms !== "number" || !Number.isInteger(ms) || ms < 100 || ms > 5000)) {
      return this.error("invalid_request", "endpointing_ms is a whole number from 100 to 5000.");
    }
    if (s.sample_rate !== undefined && s.sample_rate !== SAMPLE_RATE) return this.error("invalid_request", `sample_rate must be ${SAMPLE_RATE}.`);
    this.model = model;
    if (typeof s.language === "string") this.language = s.language;
    if (typeof ms === "number") {
      this.endpointingMs = ms;
      this.vad = new Vad(ms);
    }
    this.send({ type: "session.updated", session: this.describe() });
  }

  /** The backend stream, opened with the first audio; null (and the client told) when the model is not up. */
  private stream(): BackendStream | null {
    if (this.backend !== null) return this.backend;
    if (!this.model.ready()) {
      this.fail("model_unavailable", `The model ${this.model.name} is not ready yet; try again shortly.`);
      return null;
    }
    this.backend = this.model.open({ language: this.language, endpointingMs: this.endpointingMs }, (e) => this.heard(e));
    return this.backend;
  }

  private audio(pcm: Uint8Array): void {
    if (pcm.byteLength === 0) return;
    const backend = this.stream();
    if (backend === null) return;
    // A sample split between two messages is put back together.
    let copy: Uint8Array<ArrayBuffer>;
    if (this.odd === null) copy = pcm.slice();
    else {
      copy = new Uint8Array(pcm.byteLength + 1);
      copy[0] = this.odd;
      copy.set(pcm, 1);
    }
    this.odd = copy.byteLength % 2 === 1 ? copy[copy.byteLength - 1]! : null;
    if (this.odd !== null) copy = copy.slice(0, -1);
    if (copy.byteLength === 0) return;
    this.keep(copy);
    this.sent += copy.byteLength;
    backend.audio(copy);
    for (const v of this.vad.push(copy)) this.speech(v);
  }
  private odd: number | null = null;

  private commit(): void {
    const backend = this.stream();
    if (backend === null) return;
    this.marks.push(this.sent);
    for (const v of this.vad.reset()) this.speech(v);
    backend.commit();
  }

  private clear(): void {
    this.partial = "";
    for (const v of this.vad.reset()) this.speech(v);
    if (this.backend === null) return this.send({ type: "input_audio_buffer.cleared" });
    this.marks.push(this.sent);
    this.backend.clear();
  }

  /** Commits what is left, waits for its final (a few seconds at most), then closes. */
  private finish(): void {
    if (this.backend === null) return this.end(1000, "Closed by the client.");
    this.commit();
    this.finishing = true;
    this.finishTimer = setTimeout(() => this.end(1000, "Closed by the client."), CLOSE_WAIT_MS);
    this.afterCommit = () => {
      clearTimeout(this.finishTimer);
      this.end(1000, "Closed by the client.");
    };
  }
  private afterCommit: (() => void) | null = null;
  private finishing = false;
  private finishTimer: ReturnType<typeof setTimeout> | undefined;

  private speech(v: VadEvent): void {
    const ms = Math.round(v.at * 1000);
    if (v.type === "speech_started") this.send({ type: "input_audio_buffer.speech_started", audio_start_ms: ms, item_id: this.itemId() });
    else this.send({ type: "input_audio_buffer.speech_stopped", audio_end_ms: ms, item_id: this.itemId() });
  }

  private itemId(): string {
    return `item_${this.item}`;
  }

  /** What the backend said. */
  private heard(e: BackendEvent): void {
    if (this.gone) return;
    switch (e.type) {
      case "partial": {
        if (e.text === this.partial) return;
        const grows = e.text.startsWith(this.partial);
        const delta = grows ? e.text.slice(this.partial.length) : null;
        this.partial = e.text;
        this.send({ type: "conversation.item.input_audio_transcription.delta", item_id: this.itemId(), delta, text: e.text });
        return;
      }
      case "final":
        return this.final(e.text, e.words, e.audioEnd);
      case "cleared":
        this.base = this.marks.shift() ?? this.sent;
        this.partial = "";
        return this.send({ type: "input_audio_buffer.cleared" });
      case "committed": {
        this.base = this.marks.shift() ?? this.sent;
        this.send({ type: "input_audio_buffer.committed" });
        const after = this.afterCommit;
        if (this.marks.length === 0 && after !== null) {
          this.afterCommit = null;
          void this.queue.then(after);
        }
        return;
      }
      case "error":
        if (e.fatal) return this.fail("model_error", e.message);
        return this.error("model_error", e.message);
    }
  }

  private final(text: string, words: Word[], audioEnd: number): void {
    const base = this.base / BYTES_PER_SECOND;
    const end = Math.min(this.sent, Math.round((base + audioEnd) * SAMPLE_RATE) * 2);
    const startAt = words.length > 0 ? Math.round((base + words[0]!.start) * SAMPLE_RATE) * 2 : this.lastEnd;
    const start = Math.max(0, Math.min(startAt, end));
    this.lastEnd = end;
    this.partial = "";
    if (text === "") return;
    const id = this.itemId();
    this.item++;
    const out: OutWord[] = words.map((w) => ({
      word: w.word,
      start_ms: Math.round((base + w.start) * 1000),
      end_ms: Math.round((base + w.end) * 1000),
      ...(w.confidence !== undefined && { confidence: w.confidence }),
    }));
    const language = this.language !== "auto" ? Promise.resolve(this.language) : this.detect(start, end);
    this.later(async () => {
      const lang = await language;
      return {
        type: "conversation.item.input_audio_transcription.completed",
        item_id: id,
        transcript: text,
        language: lang,
        start_ms: Math.round((start / BYTES_PER_SECOND) * 1000),
        end_ms: Math.round((end / BYTES_PER_SECOND) * 1000),
        words: out,
      };
    });
  }

  /**
   * The language of the audio from `start` to `end` (bytes). nemo-speech often cannot tell from a few words or half
   * a sentence, so it is asked about the utterance, then the utterance with a second of silence after it (which
   * sometimes helps), then the last 15 seconds; failing all three the session's last language is kept. It is a
   * best guess: a client that knows the language should say it.
   */
  private async detect(start: number, end: number): Promise<string | null> {
    const detect = this.model.detectLanguage;
    if (detect === undefined) return null;
    const ask = (from: number, pad = 0): Promise<string | null> => {
      const pcm = this.slice(Math.max(0, Math.floor(from / 2) * 2), end, pad);
      return pcm.byteLength === pad ? Promise.resolve(null) : detect(pcm);
    };
    const near = Math.max(Math.min(start - 0.3 * BYTES_PER_SECOND, end - MIN_DETECT_SECONDS * BYTES_PER_SECOND), end - MAX_DETECT_SECONDS * BYTES_PER_SECOND);
    const wide = end - WIDE_DETECT_SECONDS * BYTES_PER_SECOND;
    const lang =
      (await ask(near)) ??
      (await ask(near, BYTES_PER_SECOND)) ??
      (wide < near - 2 * BYTES_PER_SECOND && (this.kept[0]?.at ?? end) < near ? await ask(wide) : null);
    if (lang !== null) this.detected = lang;
    return lang ?? this.detected;
  }

  private keep(pcm: Uint8Array): void {
    this.kept.push({ at: this.sent, pcm });
    const from = this.sent + pcm.byteLength - KEEP_SECONDS * BYTES_PER_SECOND;
    while (this.kept.length > 0 && this.kept[0]!.at + this.kept[0]!.pcm.byteLength <= from) this.kept.shift();
  }

  /** The audio kept from `from` to `to` (bytes), with `pad` bytes of silence after it. */
  private slice(from: number, to: number, pad = 0): Uint8Array<ArrayBuffer> {
    const parts: Uint8Array[] = [];
    for (const k of this.kept) {
      const a = Math.max(from, k.at);
      const b = Math.min(to, k.at + k.pcm.byteLength);
      if (a < b) parts.push(k.pcm.subarray(a - k.at, b - k.at));
    }
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0) + pad);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.byteLength;
    }
    return out;
  }

  private touch(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.fail("idle", `Nothing was sent for ${this.o.idleSeconds} seconds.`), this.o.idleSeconds * 1000);
  }

  private error(code: string, message: string): void {
    this.send({ type: "error", error: { code, message } });
  }

  /** Tells the client what went wrong and closes the stream. */
  private fail(code: string, message: string): void {
    if (this.gone || this.closing) return;
    clearTimeout(this.finishTimer);
    this.afterCommit = null;
    this.error(code, message);
    this.backend?.close();
    this.backend = null;
    this.end(code === "model_error" ? 1011 : 1000, code);
  }

  private send(event: object): void {
    this.later(() => event);
  }

  /** Sends an event once everything before it has gone. */
  private later(make: () => object | Promise<object>): void {
    this.queue = this.queue.then(async () => {
      const event = await make();
      if (!this.gone) this.ws.send(JSON.stringify(event));
    }).catch((e) => this.o.log("stream send failed", { session: this.id, error: e }));
  }
}
