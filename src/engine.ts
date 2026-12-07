// What every model backend gives saywhat. The stream server speaks only to this, so a backend can be swapped
// in config.toml without a client noticing. Audio is always PCM16 little-endian, 16 kHz, mono.

/** A word of a final transcript; times in seconds from the start of the backend stream's audio. */
export type Word = { word: string; start: number; end: number; confidence?: number };

/** What a backend stream says. Times are seconds of audio since the stream began or was last committed. */
export type BackendEvent =
  /** The current utterance as heard so far, in full; it may still change. */
  | { type: "partial"; text: string }
  /** The utterance is over: its text and words, and how much audio the backend had read when it ended it. */
  | { type: "final"; text: string; words: Word[]; audioEnd: number }
  /** A commit is done: every final for the audio sent before it has been given, and time starts again at 0. */
  | { type: "committed" }
  /** A clear is done: the audio before it is dropped, and time starts again at 0. */
  | { type: "cleared" }
  /** Something went wrong; `fatal` when the stream is over. */
  | { type: "error"; message: string; fatal: boolean };

/** What the client asked for, as the backend should hear it. */
export type StreamOptions = {
  /** A language code ("en", "es-ES"), or "auto" to let the model tell. */
  language: string;
  /** Silence after speech that ends an utterance. */
  endpointingMs: number;
};

/** One open stream of audio into a backend. */
export interface BackendStream {
  /** Sends audio. The stream keeps what is sent before the backend is ready, in order. */
  audio(pcm: Uint8Array<ArrayBuffer>): void;
  /** Ends the current utterance now: its final comes, then a `committed` event. */
  commit(): void;
  /** Drops the audio of the current utterance that has not been finalised: a `cleared` event follows. */
  clear(): void;
  /** Closes the stream; no event follows. */
  close(): void;
}

/** A model saywhat can offer: one engine, set up from its section of config.toml. */
export interface Model {
  readonly name: string;
  readonly engine: string;
  /** Whether a stream may be opened now. */
  ready(): boolean;
  /** Brings the model up (starts its server when saywhat runs it). Throws if it cannot. */
  start(): Promise<void>;
  /** Takes the model down; nothing may be opened after. */
  stop(): void;
  /** Opens a stream; `on` hears what it says, never after `close`. */
  open(options: StreamOptions, on: (event: BackendEvent) => void): BackendStream;
  /** The language spoken in a stretch of audio, as a BCP-47 code ("en-US"), or null when it cannot tell. */
  detectLanguage?(pcm: Uint8Array<ArrayBuffer>): Promise<string | null>;
}

/** What an engine is given to make a model: where to log, where its own logs go, and where it may keep state between runs. */
export type EngineContext = { log: (msg: string, fields?: Record<string, unknown>) => void; logsDir: string; stateDir: string };

/** Makes a model from its config section. Throws an Error whose message says what is wrong with the settings. */
export type Engine = (name: string, settings: Record<string, unknown>, ctx: EngineContext) => Model;
