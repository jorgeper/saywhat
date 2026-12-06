// Tickets for the audio stream. A browser cannot put a token on a WebSocket, so the page (or anyone the core
// lets in) asks the core for a ticket and opens the stream with `?ticket=`. A ticket works once, within half
// a minute, and is kept only in memory.
import { randomBytes } from "node:crypto";

export const TICKET_SECONDS = 30;

/** Who a ticket was given to, for the log. */
export type Holder = { as: string };

export class Tickets {
  private live = new Map<string, { holder: Holder; until: number }>();

  constructor(private now: () => number = Date.now) {}

  /** A new ticket for `holder`, and when it stops working (ms since 1970). */
  issue(holder: Holder): { ticket: string; expiresAt: number } {
    this.sweep();
    const ticket = randomBytes(24).toString("base64url");
    const expiresAt = this.now() + TICKET_SECONDS * 1000;
    this.live.set(ticket, { holder, until: expiresAt });
    return { ticket, expiresAt };
  }

  /** Uses a ticket up: its holder, or null when it is unknown, used or too old. */
  take(ticket: string): Holder | null {
    const t = this.live.get(ticket);
    if (t === undefined) return null;
    this.live.delete(ticket);
    return t.until > this.now() ? t.holder : null;
  }

  private sweep(): void {
    const now = this.now();
    for (const [k, t] of this.live) if (t.until <= now) this.live.delete(k);
  }
}
