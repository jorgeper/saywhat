/** What went wrong: one of the stream's own codes (`model_unavailable`, `unknown_model`, …), or `unreachable`,
 * `mic_denied` or `no_mic`. */
export type DictationError = { code: string; message: string };

/** How to reach a stream, for one dictation. */
export type SaywhatTarget = {
  /** The stream's address: saywhat's `/v1/realtime`, with `?ticket=` for a ticket, or a relay in front of it. */
  url: string | URL;
  /** Offered beside `saywhat`, such as `tokenProtocol(token)`. */
  protocols?: string[];
};

export type SaywhatSourceOptions = {
  /** Called for each dictation. A same-origin relay, a one-use ticket in the url, or an access token. */
  connect: () => SaywhatTarget | Promise<SaywhatTarget>;
  /** The address the page serves `web/pcm16-worklet.js` at (see `WORKLET_FILE`). Never a `blob:` or `data:` URL. */
  worklet: string;
  /** The model's name in saywhat's config; saywhat's default otherwise. */
  model?: string;
};

/** The events of a completed utterance, given to `final` as `info`. */
export type SaywhatCompleted = {
  type: "conversation.item.input_audio_transcription.completed";
  item_id: string;
  transcript: string;
  language: string | null;
  start_ms: number;
  end_ms: number;
  words: { word: string; start_ms: number; end_ms: number; confidence?: number }[];
};

export type DictationHandlers = {
  /** The utterance so far; each one replaces the last. */
  partial(text: string): void;
  /** The utterance, done. */
  final(text: string, info?: unknown): void;
  /** Speech heard (true) or stopped (false). */
  speech(speaking: boolean): void;
  error(e: DictationError): void;
  /** The stream is over, whoever ended it. Called exactly once. */
  end(): void;
};

/** Fits tofu's `DictationSource`. */
export type SaywhatSource = {
  /** Resolves once the microphone is on; rejects with a `DictationError` when it cannot be had. */
  start(options: { language?: string }, on: DictationHandlers): Promise<{ stop(): void }>;
};

export function saywhatSource(options: SaywhatSourceOptions): SaywhatSource;

/** The subprotocol that carries an access token, `saywhat.token.<token>`. Throws for a string no token can be. */
export function tokenProtocol(token: string): string;

/** The worklet's absolute path on disk, for an app's server to serve. Empty in a browser. */
export const WORKLET_FILE: string;
