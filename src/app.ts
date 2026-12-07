import { timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { type AppDef, paths, readEnv, tailscaleIdentity } from "spacemonkey";
import { BackgroundError, command, restartCore, serve, serviceInstall, serviceStatus, serviceUninstall, startCore, stopCore } from "./background.ts";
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

  const self: AppDef & { stream(): Stream | null } = {
    name: "saywhat",
    version: "0.2.0",
    about: "saywhat turns speech into text as it is spoken, on this computer's GPU, for apps on the tailnet. Audio streams over a WebSocket; the models it runs are set in config.toml.",
    port: 8091,
    pagePort: 8092,
    methods: makeMethods(tickets, live),
    migrations: [],
    web: join(import.meta.dir, "web"),
    identify: tailscaleIdentity(),
    // Tailscale Funnel would put this on the public internet. Never.
    gate: (req) => (req.headers.has("tailscale-funnel-request") ? new Response("Not served over Tailscale Funnel.", { status: 403 }) : undefined),
    commands: {
      listen,
      serve: {
        about: "Run the core, the stream and the models in this terminal; Ctrl+C stops them. `--as <login>` takes every visitor of the page to be that person, to try it on one computer.",
        run: (args, io) => serve(self, args, io),
      },
      start: command("Run saywhat in the background, with no terminal; its output goes to logs/serve.out.", (d, args) => (noWords("start", args), startCore(d))),
      stop: command("Stop saywhat running in the background, and the model servers it started.", (d, args) => (noWords("stop", args), stopCore(d))),
      restart: command("Stop saywhat if it runs, then start it in the background.", (d, args) => (noWords("restart", args), restartCore(d))),
      "service install": command("Windows: start saywhat, with no window, each time you log in (a Task Scheduler task). `--force` makes the task again.", (d, args) => {
        noWords("service install", args.filter((a) => a !== "--force"));
        return serviceInstall(d, { force: args.includes("--force") });
      }),
      "service uninstall": command("Windows: no longer start saywhat at log-in. It keeps running until `saywhat stop`.", (d, args) => (noWords("service uninstall", args), serviceUninstall(d))),
      "service status": command("Windows: whether the log-in task is installed, and whether saywhat is running.", (d, args) => (noWords("service status", args), serviceStatus(d))),
    },
    stream: () => stream,

    // The models come up after the core is listening, since loading one can take a while; the stream answers
    // "model_unavailable" until then.
    async started(core, say) {
      const settings = readSettings(core.config);
      const p = paths(core.home, "saywhat");
      const ctx = { log: core.log, logsDir: dirname(p.log), stateDir: dirname(p.lock) };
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
  return self;
}

function noWords(name: string, args: string[]): void {
  if (args.length > 0) throw new BackgroundError(`saywhat ${name} takes no "${args[0]}".`);
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const def = makeDef();
