// What saywhat's core does, beside the audio stream: say which models there are, and hand out tickets for the
// stream. Each method is at once a call from the page, a command (`saywhat models list`) and, with "agent" in
// `who`, a tool.
import { method, type Caller, type Table } from "spacemonkey";
import { z } from "zod";
import { readSettings } from "./config.ts";
import { PATH } from "./stream.ts";
import type { Tickets } from "./tickets.ts";

/** What the methods need from the running service: whether each model is up. Null when it is not serving. */
export type Live = { ready(model: string): boolean } | null;

const ModelInfo = z.object({ name: z.string(), engine: z.string(), default: z.boolean(), ready: z.boolean() });
const Ticket = z.object({
  ticket: z.string(),
  expires_at: z.number().int(),
  port: z.number().int(),
  path: z.string(),
});
export type Ticket = z.infer<typeof Ticket>;

/** How a caller is named in the log. */
export const callerName = (c: Caller): string => (c.kind === "person" ? c.person.id : c.kind === "agent" ? `agent:${c.name}` : "owner");

export function makeMethods(tickets: Tickets, live: () => Live): Table {
  return {
    "models.list": method({
      about: "The speech-to-text models this saywhat offers, which is the default, and whether each is ready.",
      who: ["member", "agent"],
      output: z.array(ModelInfo),
      run: ({ config }) => {
        const s = readSettings(config);
        const now = live();
        return s.models.map((m) => ({ name: m.name, engine: m.engine, default: m.name === s.defaultModel, ready: now?.ready(m.name) ?? false }));
      },
      show: (models: z.infer<typeof ModelInfo>[]) =>
        models.map((m) => `${m.name}  ${m.engine}${m.default ? "  (default)" : ""}  ${m.ready ? "ready" : "not ready"}`).join("\n"),
    }),

    "stream.ticket": method({
      about: `A ticket to open the audio stream once, within 30 seconds: ws://127.0.0.1:<port>${PATH}?ticket=<ticket>.`,
      who: ["member", "agent"],
      output: Ticket,
      run: ({ caller, config }) => {
        const { ticket, expiresAt } = tickets.issue({ as: callerName(caller) });
        return { ticket, expires_at: expiresAt, port: readSettings(config).stream.port, path: PATH };
      },
      show: (t: Ticket) => t.ticket,
    }),
  };
}
