/** MCP Events (SEP-3415) over Streamable HTTP, protocol 2026-07-28: requests and one self-healing subscription. */

const PROTOCOL = "2026-07-28";
const EXTENSION = "io.modelcontextprotocol/events";
const META = "io.modelcontextprotocol/";
const REQUEST_TIMEOUT_MS = 15_000;
const POLL_FLOOR_MS = 1_000;
const DEFAULT_POLL_MS = 30_000;

export type JsonObject = Record<string, unknown>;

export interface McpEvent {
  eventId: string;
  name: string;
  timestamp: string;
  data: JsonObject;
}

/** Events in order, the position after them, and whether earlier events were lost. */
export interface Update {
  events: McpEvent[];
  cursor?: string;
  truncated: boolean;
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(what: string): Error {
  return new Error(`invalid ${what} from server`);
}

/** A JSON-RPC error from the server, carrying the Events `data.reason` when present. */
export class EventsRpcError extends Error {
  readonly reason: string | undefined;

  constructor(message: string, reason?: string) {
    super(reason ? `${message} (${reason})` : message);
    this.name = "EventsRpcError";
    this.reason = reason;
  }
}

/** A JSON-RPC error, with the reason that Events errors may carry: the message alone can be too general to act on. */
function rpcError(error: JsonObject): Error {
  const reason =
    isObject(error.data) && typeof error.data.reason === "string" ? error.data.reason : undefined;
  return new EventsRpcError(String(error.message), reason);
}

function readCursor(value: JsonObject): { cursor?: string } {
  return typeof value.cursor === "string" ? { cursor: value.cursor } : {};
}

function readEvent(value: unknown, name: string): McpEvent {
  if (
    !isObject(value) ||
    typeof value.eventId !== "string" ||
    value.name !== name ||
    typeof value.timestamp !== "string" ||
    !isObject(value.data)
  ) {
    throw invalid("event");
  }
  const { eventId, timestamp, data } = value;
  return { eventId, name, timestamp, data };
}

/** Values a header cannot carry as they are travel in Base64 (SEP-2243). */
function headerValue(value: string): string {
  if (/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(value) && !value.startsWith("=?base64?")) return value;
  return `=?base64?${Buffer.from(value).toString("base64")}?=`;
}

/** `Mcp-Param-*` headers for the arguments whose schema asks for one. */
function paramHeaders(schema: unknown, args: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!isObject(schema) || !isObject(schema.properties) || !isObject(args)) return headers;
  for (const [key, property] of Object.entries(schema.properties)) {
    const value = args[key];
    if (!isObject(property) || value === undefined || value === null) continue;
    const header = property["x-mcp-header"];
    if (typeof header === "string" && typeof value !== "object") {
      headers[`Mcp-Param-${header}`] = headerValue(String(value));
    }
    Object.assign(headers, paramHeaders(property, value));
  }
  return headers;
}

/** The `data` of each server-sent event. */
async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      if (line === "" && data.length > 0) {
        yield data.join("\n");
        data = [];
      }
    }
  }
}

export interface Endpoint {
  url: string;
  headers: Record<string, string>;
}

let nextId = 1;

/** Send one request and yield its notifications; returns its result. */
async function* exchange(
  endpoint: Endpoint,
  method: string,
  params: JsonObject,
  signal: AbortSignal,
  routing: Record<string, string> = {},
): AsyncGenerator<{ method: string; params: JsonObject }, JsonObject> {
  const id = `events-${nextId++}`;
  const response = await fetch(endpoint.url, {
    method: "POST",
    signal,
    headers: {
      ...endpoint.headers,
      ...routing,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": PROTOCOL,
      "mcp-method": method,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          [`${META}protocolVersion`]: PROTOCOL,
          [`${META}clientInfo`]: { name: "pi-mcp-events", version: "0.1.0" },
          [`${META}clientCapabilities`]: {},
        },
      },
    }),
  });
  const type = response.headers.get("content-type") ?? "";
  if (!response.body || !/^(application\/json|text\/event-stream)/.test(type)) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status} without an MCP response`);
  }
  const messages = type.startsWith("text/event-stream") ? sseData(response.body) : [await response.text()];
  for await (const text of messages) {
    const message: unknown = JSON.parse(text);
    if (!isObject(message)) throw invalid("message");
    if (typeof message.method === "string") {
      const notification = isObject(message.params) ? message.params : {};
      const meta = isObject(notification._meta) ? notification._meta : {};
      if (message.method.startsWith("notifications/events/") && meta[`${META}subscriptionId`] !== id) {
        throw invalid("subscription id");
      }
      yield { method: message.method, params: notification };
    } else if (isObject(message.error)) {
      throw rpcError(message.error);
    } else if (isObject(message.result)) {
      return message.result;
    } else {
      throw new Error(`HTTP ${response.status} without an MCP response`);
    }
  }
  throw new Error("connection closed by server");
}

async function call(
  endpoint: Endpoint,
  method: string,
  params: JsonObject,
  signal: AbortSignal,
  routing?: Record<string, string>,
): Promise<JsonObject> {
  const limited = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  const messages = exchange(endpoint, method, params, limited, routing);
  for (;;) {
    const next = await messages.next();
    if (next.done) return next.value;
  }
}

async function describe(endpoint: Endpoint, name: string, signal: AbortSignal): Promise<JsonObject> {
  const { capabilities } = await call(endpoint, "server/discover", {}, signal);
  if (
    !isObject(capabilities) ||
    !isObject(capabilities.extensions) ||
    !(EXTENSION in capabilities.extensions)
  ) {
    throw new Error("server does not offer MCP Events");
  }
  let cursor: string | undefined;
  do {
    const page = await call(endpoint, "events/list", cursor === undefined ? {} : { cursor }, signal);
    const found = Array.isArray(page.events)
      ? page.events.find((event: unknown) => isObject(event) && event.name === name)
      : undefined;
    if (found) return found;
    cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
  } while (cursor !== undefined);
  throw new Error(`server has no event "${name}"`);
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export interface SubscriptionOptions {
  endpoint: Endpoint;
  name: string;
  arguments?: JsonObject;
  /** Resume after this position; without one the server picks the start. */
  cursor?: string;
  onUpdate(update: Update): void;
  /** The error that interrupted delivery, or undefined once delivery works. */
  onStatus(error: Error | undefined): void;
  backoff?: { initialMs: number; maxMs: number };
}

/** One event subscription that reconnects until closed, by push when offered and by poll otherwise. */
export class Subscription {
  private readonly closed = new AbortController();
  private retryNow = new AbortController();
  private cursor: string | undefined;
  private attempt = 0;

  constructor(private readonly options: SubscriptionOptions) {
    this.cursor = options.cursor;
    void this.run();
  }

  close(): void {
    this.closed.abort();
  }

  /** Try again without waiting, if the current attempt fails or already did. */
  retry(): void {
    this.retryNow.abort();
  }

  private async run(): Promise<void> {
    const { initialMs, maxMs } = this.options.backoff ?? {
      initialMs: 500,
      maxMs: 30_000,
    };
    const closed = this.closed.signal;
    while (!closed.aborted) {
      this.retryNow = new AbortController();
      try {
        await this.deliver();
      } catch (error) {
        if (closed.aborted) return;
        this.options.onStatus(error instanceof Error ? error : new Error(String(error)));
      }
      const ceiling = Math.min(initialMs * 2 ** this.attempt++, maxMs);
      await sleep(ceiling * (0.5 + Math.random() / 2), AbortSignal.any([closed, this.retryNow.signal]));
    }
  }

  private async deliver(): Promise<void> {
    const { endpoint, name } = this.options;
    const descriptor = await describe(endpoint, name, this.closed.signal);
    const routing = {
      "mcp-name": headerValue(name),
      ...paramHeaders(descriptor.inputSchema, this.options.arguments),
    };
    const modes: unknown[] = Array.isArray(descriptor.delivery) ? descriptor.delivery : [];
    if (modes.includes("push")) return this.push(routing);
    if (modes.includes("poll")) return this.poll(routing);
    throw new Error(`"${name}" offers neither push nor poll`);
  }

  private params(): JsonObject {
    return {
      name: this.options.name,
      ...(this.options.arguments ? { arguments: this.options.arguments } : {}),
      ...(this.cursor === undefined ? {} : { cursor: this.cursor }),
    };
  }

  private accept(update: Update): void {
    if (this.closed.signal.aborted) return;
    if (update.cursor !== undefined) this.cursor = update.cursor;
    this.options.onUpdate(update);
  }

  private async poll(routing: Record<string, string>): Promise<void> {
    const { endpoint, name, onStatus } = this.options;
    const closed = this.closed.signal;
    while (!closed.aborted) {
      const before = this.cursor;
      const page = await call(endpoint, "events/poll", this.params(), closed, routing);
      if (!Array.isArray(page.events)) throw invalid("poll result");
      const events = page.events.map((event: unknown) => readEvent(event, name));
      this.attempt = 0;
      onStatus(undefined);
      this.accept({
        events,
        truncated: page.truncated === true,
        ...readCursor(page),
      });
      if (page.hasMore === true && this.cursor !== before) continue;
      const suggested = typeof page.nextPollMs === "number" ? page.nextPollMs : DEFAULT_POLL_MS;
      await sleep(page.hasMore === true ? POLL_FLOOR_MS : Math.max(suggested, POLL_FLOOR_MS), closed);
    }
  }

  private async push(routing: Record<string, string>): Promise<void> {
    const { endpoint, name, onStatus } = this.options;
    const silence = new AbortController();
    let limitMs = REQUEST_TIMEOUT_MS;
    const expire = () => silence.abort(new Error("server went silent"));
    let watchdog = setTimeout(expire, limitMs);
    const signal = AbortSignal.any([this.closed.signal, silence.signal]);
    let active = false;
    try {
      for await (const { method, params } of exchange(
        endpoint,
        "events/stream",
        this.params(),
        signal,
        routing,
      )) {
        if (method === "notifications/events/active") {
          if (typeof params.heartbeatMs !== "number" || params.heartbeatMs <= 0) throw invalid("heartbeat");
          active = true;
          limitMs = params.heartbeatMs * 3;
          onStatus(undefined);
          this.accept({
            events: [],
            truncated: params.truncated === true,
            ...readCursor(params),
          });
        } else if (method.startsWith("notifications/events/") && !active) {
          throw invalid("first frame");
        } else if (method === "notifications/events/event") {
          this.attempt = 0;
          this.accept({
            events: [readEvent(params, name)],
            truncated: false,
            ...readCursor(params),
          });
        } else if (method === "notifications/events/heartbeat") {
          this.attempt = 0;
          this.accept({ events: [], truncated: false, ...readCursor(params) });
        } else if (method === "notifications/events/error" || method === "notifications/events/terminated") {
          const failure = rpcError(isObject(params.error) ? params.error : {});
          if (method.endsWith("terminated")) throw failure;
          onStatus(failure);
        }
        clearTimeout(watchdog);
        watchdog = setTimeout(expire, limitMs);
      }
      throw new Error("subscription ended by server");
    } finally {
      clearTimeout(watchdog);
    }
  }
}
