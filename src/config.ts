// What saywhat reads from its config.toml: the stream port and its limits, and the models it offers. Every
// value has a default, so an app with no config.toml runs Nemotron through a nemo-speech it starts itself.
import { z } from "zod";

/** One model as configured: its name, the engine that runs it, and the engine's own settings, unread here. */
export type ModelConfig = { name: string; engine: string; settings: Record<string, unknown> };

export type Settings = {
  stream: { port: number; maxSessions: number; maxSessionSeconds: number; idleSeconds: number; endpointingMs: number };
  models: ModelConfig[];
  defaultModel: string;
};

const Stream = z
  .object({
    port: z.number().int().min(1).max(65535).default(8093),
    max_sessions: z.number().int().min(1).max(64).default(8),
    max_session_minutes: z.number().min(1).max(24 * 60).default(30),
    idle_seconds: z.number().min(5).max(3600).default(60),
    endpointing_ms: z.number().int().min(100).max(5000).default(800),
  })
  .strict();

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The model saywhat offers when config.toml names none. */
const DEFAULT_MODELS = { default: "nemotron", nemotron: { engine: "nemo-speech" } };

/** A config value that is wrong: the sentence says which and why. */
export class ConfigError extends Error {}

/**
 * Reads saywhat's part of config.toml (`[stream]` and `[models]`); `env` may override the stream port with
 * `SAYWHAT_STREAM_PORT`. Throws a `ConfigError` naming the first thing that is wrong.
 */
export function readSettings(config: Record<string, unknown>, env: Record<string, string | undefined> = process.env): Settings {
  const streamRaw = config.stream ?? {};
  const stream = Stream.safeParse(streamRaw);
  if (!stream.success) throw new ConfigError(`[stream] in config.toml: ${z.prettifyError(stream.error)}`);
  let port = stream.data.port;
  const envPort = env.SAYWHAT_STREAM_PORT;
  if (envPort !== undefined && envPort !== "") {
    port = Number(envPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("SAYWHAT_STREAM_PORT is not a port number.");
  }

  const raw = config.models ?? DEFAULT_MODELS;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ConfigError("[models] in config.toml must be a table.");
  const models: ModelConfig[] = [];
  let defaultModel: string | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (key === "default") {
      if (typeof value !== "string") throw new ConfigError("models.default must be the name of a model.");
      defaultModel = value;
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(`models.${key} must be a table ([models.${key}]).`);
    if (!NAME.test(key)) throw new ConfigError(`models.${key}: a model's name is lower-case letters, digits, '.', '_' or '-'.`);
    const { engine, ...settings } = value as Record<string, unknown>;
    if (typeof engine !== "string" || engine === "") throw new ConfigError(`models.${key} needs an engine, such as engine = "nemo-speech".`);
    models.push({ name: key, engine, settings });
  }
  if (models.length === 0) throw new ConfigError("[models] in config.toml lists no model.");
  defaultModel ??= models[0]!.name;
  if (!models.some((m) => m.name === defaultModel)) throw new ConfigError(`models.default is "${defaultModel}", which is not one of the models.`);

  const s = stream.data;
  return {
    stream: { port, maxSessions: s.max_sessions, maxSessionSeconds: Math.round(s.max_session_minutes * 60), idleSeconds: s.idle_seconds, endpointingMs: s.endpointing_ms },
    models,
    defaultModel,
  };
}
