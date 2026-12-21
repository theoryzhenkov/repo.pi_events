import type { McpEvent, Update } from "./client.ts";

/** One event, or the loss of some, as handed to the agent. */
export type Item = { server: string; event: string } & (
  | { eventId: string; timestamp: string; data: McpEvent["data"] }
  | { truncated: true }
);

export interface Batch {
  items: Item[];
  /** Ids to recognise these events by if the server sends them again. */
  seen: string[];
  /** Positions that are safe to resume from once this batch is in the session. */
  cursors: Record<string, string>;
}

const REMEMBERED_IDS = 1_000;

/**
 * Collects events from all subscriptions and hands them out one batch at a time. A batch counts as
 * delivered only when `confirm` is called, so events that arrive while Pi still holds one wait for the next.
 */
export class Inbox {
  private pending: { id?: string; item: Item }[] = [];
  private inFlight: { id?: string; item: Item }[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly cursors: Record<string, string>;
  private readonly seen: Set<string>;

  constructor(
    /** Returns false when the batch cannot be taken now; it is offered again later. */
    private readonly deliver: (batch: Batch) => boolean,
    saved: { cursors: Record<string, string>; seen: Iterable<string> },
    private readonly windowMs = 500,
  ) {
    this.cursors = { ...saved.cursors };
    this.seen = new Set(saved.seen);
  }

  receive(key: string, source: { server: string; event: string }, update: Update): void {
    if (update.truncated) this.pending.push({ item: { ...source, truncated: true } });
    for (const { eventId, timestamp, data } of update.events) {
      const id = JSON.stringify([key, eventId]);
      if (this.seen.has(id)) continue;
      this.seen.add(id);
      if (this.seen.size > REMEMBERED_IDS) this.seen.delete(this.seen.values().next().value ?? "");
      this.pending.push({ id, item: { ...source, eventId, timestamp, data } });
    }
    if (update.cursor !== undefined) this.cursors[key] = update.cursor;
    this.schedule();
  }

  /** The batch handed out last is in the session. */
  confirm(): void {
    this.inFlight = [];
    this.schedule();
  }

  /** Pi dropped the batch handed out last, for example because the user interrupted the turn. */
  requeue(): void {
    this.pending.unshift(...this.inFlight);
    this.confirm();
  }

  /** Current positions, or undefined while they cover events the session does not have yet. */
  settledCursors(): Record<string, string> | undefined {
    return this.pending.length + this.inFlight.length === 0 ? { ...this.cursors } : undefined;
  }

  close(): void {
    clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.timer !== undefined || this.pending.length === 0 || this.inFlight.length > 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.inFlight = this.pending;
      this.pending = [];
      const items = this.inFlight.map(({ item }) => item);
      const seen = this.inFlight.flatMap(({ id }) => (id === undefined ? [] : [id]));
      if (!this.deliver({ items, seen, cursors: { ...this.cursors } })) this.requeue();
    }, this.windowMs);
  }
}
