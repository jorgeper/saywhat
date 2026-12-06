import { timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { type AppDef, paths, readEnv, tailscaleIdentity } from "spacemonkey";
import { readSettings } from "./config.ts";
import type { Engine, Model } from "./engine.ts";
import { nemoSpeech } from "./engines/nemo.ts";
import { listen } from "./listen.ts";
import { callerName, type Live, makeMethods } from "./methods.ts";
import { Models, type Stream, startStream } from "./stream.ts";
import { Tickets } from "./tickets.ts";

/** The engines a model in config.toml may name. */
export const ENGINES: Record<string, Engine> = { "nemo-speech": nemoSpeech };

/**
 * saywhat as a spacemonkey app. `engines` and `streamPort` are for tests: a fake engine, and port 0 for any
 * free port.
 */
export function makeDef(opts: { engines?: Record<string, Engine>; streamPort?: number } = {}): AppDef & { stream(): Stream | null } {
  const engines = opts.engines ?? ENGINES;
  const tickets = new Tickets();
  let models: Models | null = null;
  let stream: Stream | null = null;
  const live = (): Live => (models === null ? null : { ready: (name) => models?.get(name)?.ready() ?? false });

  return {
    name: "saywhat",
    version: "0.1.0",
    about: "saywhat turns speech into text as it is spoken, on this computer's GPU, for apps on the tailnet. Audio streams over a WebSocket; the models it runs are set in config.toml.",
    port: 8091,
    pagePort: 8092,
    methods: makeMethods(tickets, live),
    migrations: [],
    web: join(import.meta.dir, "web"),
    identify: tailscaleIdentity(),
    // Tailscale Funnel would put this on the public internet. Never.
    gate: (req) => (req.headers.has("tailscale-funnel-request") ? new Response("Not served over Tailscale Funnel.", { status: 403 }) : undefined),
    commands: { listen },
    stream: () => stream,

    // The models come up after the core is listening, since loading one can take a while; the stream answers
    // "model_unavailable" until then.
    async started(core, say) {
      const settings = readSettings(core.config);
      const ctx = { log: core.log, logsDir: dirname(paths(core.home, "saywhat").log) };
      const list: Model[] = settings.models.map((m) => {
        const engine = engines[m.engine];
        if (engine === undefined) throw new Error(`models.${m.name} names the engine "${m.engine}"; there are ${Object.keys(engines).join(", ")}.`);
        return engine(m.name, m.settings, ctx);
      });
      models = new Models(list, settings.defaultModel);
      const owner = readEnv(core.home).SAYWHAT_TOKEN;
      stream = startStream({
        ...settings.stream,
        port: opts.streamPort ?? settings.stream.port,
        models,
        tickets,
        authorize: (token) => {
          if (owner !== undefined && same(token, owner)) return { as: "owner" };
          const agent = core.agentFor(token);
          return agent === null ? null : { as: callerName(agent) };
        },
        log: core.log,
      });
      say(`Stream: ws://127.0.0.1:${stream.port}/v1/realtime`);
      let stopped = false;
      for (const m of list) {
        m.start().then(
          () => !stopped && say(`Model ${m.name} is ready.`),
          (e: Error) => {
            core.log("model could not start", { model: m.name, error: e });
            if (!stopped) say(`Model ${m.name} could not start: ${e.message}`);
          },
        );
      }
      return () => {
        stopped = true;
        stream?.stop();
        for (const m of list) m.stop();
        stream = null;
        models = null;
      };
    },
  };
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const def = makeDef();
