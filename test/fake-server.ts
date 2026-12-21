/** A small MCP Events server on one event type, "demo.event", plus a scripted model for running a real Pi. */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

type Json = Record<string, unknown>;

export interface Recorded {
  method: string;
  params: Json;
  headers: IncomingMessage["headers"];
}

export class FakeServer {
  readonly requests: Recorded[] = [];
  /** Conversations sent to the scripted model. */
  readonly prompts: Json[] = [];
  delivery = ["poll", "push"];
  inputSchema: Json = { type: "object" };
  joined = true;
  heartbeatMs = 1_000;
  nextPollMs = 1_000;
  pageSize = 100;
  /** Cursors below this were pruned. */
  oldest = 0;
  modelDelayMs = 0;
  /** Context size the scripted model reports. */
  promptTokens = 0;
  /** Keep streams open but send nothing on them. */
  muted = false;
  /** Position n is the state after n events. */
  private readonly events: Json[] = [];
  private readonly streams = new Map<ServerResponse, unknown>();
  private readonly http = createServer((request, response) => void this.handle(request, response));

  async start(port = 0): Promise<this> {
    await new Promise<void>((resolve) => this.http.listen(port, "127.0.0.1", resolve));
    return this;
  }

  get origin(): string {
    return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.http.closeAllConnections();
    await new Promise((resolve) => this.http.close(resolve));
  }

  emit(data: Json, eventId = `event-${this.events.length + 1}`): void {
    this.events.push({
      eventId,
      name: "demo.event",
      timestamp: new Date().toISOString(),
      data,
      cursor: String(this.events.length + 1),
    });
    for (const [stream, id] of this.streams) this.frame(stream, id, "event", this.events.at(-1) ?? {});
  }

  /** Break every open stream without a final message. */
  dropStreams(): void {
    for (const stream of this.streams.keys()) stream.destroy();
    this.streams.clear();
  }

  terminate(): void {
    for (const [stream, id] of this.streams) {
      this.frame(stream, id, "terminated", {
        error: { code: -32024, message: "Events access forbidden", data: { reason: "not_joined" } },
      });
    }
    this.streams.clear();
  }

  sent(method: string): Recorded[] {
    return this.requests.filter((request) => request.method === method);
  }

  private frame(stream: ServerResponse, id: unknown, kind: string, params: Json): void {
    const _meta = { "io.modelcontextprotocol/subscriptionId": id };
    const message = {
      jsonrpc: "2.0",
      method: `notifications/events/${kind}`,
      params: { ...params, _meta },
    };
    if (!this.muted) stream.write(`data: ${JSON.stringify(message)}\n\n`);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let text = "";
    for await (const chunk of request) text += chunk;
    if (request.method === "GET") {
      response.end(JSON.stringify({ requests: this.requests, prompts: this.prompts }));
      return;
    }
    const body = JSON.parse(text || "{}") as Json;
    if (request.url === "/emit") {
      this.emit(body);
      response.end();
    } else if (request.url === "/configure") {
      Object.assign(this, body);
      response.end();
    } else if (request.url === "/v1/chat/completions") {
      await this.complete(body, response);
    } else {
      this.rpc(body, request, response);
    }
  }

  private rpc(body: Json, request: IncomingMessage, response: ServerResponse): unknown {
    const method = String(body.method);
    const params = (body.params ?? {}) as Json;
    this.requests.push({ method, params, headers: request.headers });
    const reply = (payload: Json) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...payload }));
    };
    const fail = (code: number, message: string, data?: Json) => reply({ error: { code, message, data } });
    const succeed = (result: Json) => reply({ result: { resultType: "complete", ...result } });

    if (method === "server/discover") {
      return succeed({
        supportedVersions: ["2026-07-28"],
        capabilities: {
          tools: {},
          extensions: { "io.modelcontextprotocol/events": {} },
        },
      });
    }
    if (method === "tools/list") {
      return succeed({
        tools: [
          {
            name: "join",
            description: "Join",
            inputSchema: { type: "object" },
          },
        ],
      });
    }
    if (method === "tools/call") {
      this.joined = true;
      return succeed({ content: [{ type: "text", text: "joined" }] });
    }
    if (method === "events/list") {
      const { delivery, inputSchema } = this;
      return succeed({
        events: [{ name: "demo.event", delivery, inputSchema, payloadSchema: {} }],
      });
    }
    if (method !== "events/poll" && method !== "events/stream") return fail(-32601, "unknown method");
    if (request.headers["mcp-name"] !== params.name) return fail(-32020, "header mismatch");
    if (!this.joined) return fail(-32024, "Events access forbidden", { reason: "not_joined" });

    const asked = params.cursor === undefined ? this.events.length : Number(params.cursor);
    const truncated = asked < this.oldest;
    const from = Math.max(asked, this.oldest);
    if (method === "events/poll") {
      const events = this.events.slice(from, from + this.pageSize).map(({ cursor: _, ...event }) => event);
      const end = from + events.length;
      return succeed({
        events,
        cursor: String(end),
        truncated,
        hasMore: end < this.events.length,
        nextPollMs: this.nextPollMs,
      });
    }
    response.setHeader("content-type", "text/event-stream");
    this.frame(response, body.id, "active", {
      cursor: String(from),
      truncated,
      heartbeatMs: this.heartbeatMs,
    });
    for (const event of this.events.slice(from)) this.frame(response, body.id, "event", event);
    this.streams.set(response, body.id);
    const heartbeat = setInterval(
      () =>
        this.frame(response, body.id, "heartbeat", {
          cursor: String(this.events.length),
        }),
      this.heartbeatMs,
    );
    response.on("close", () => {
      clearInterval(heartbeat);
      this.streams.delete(response);
    });
  }

  /** Calls the join tool when the user says "join", otherwise answers "ok" after `modelDelayMs`. */
  private async complete(body: Json, response: ServerResponse): Promise<void> {
    this.prompts.push(body);
    await new Promise((resolve) => setTimeout(resolve, this.modelDelayMs));
    const last = (body.messages as { role: string; content: unknown }[]).at(-1);
    const wantsJoin = last?.role === "user" && /\bjoin now\b/.test(JSON.stringify(last.content));
    const delta = wantsJoin
      ? {
          tool_calls: [
            {
              index: 0,
              id: "call-1",
              type: "function",
              function: { name: "mcp__demo__join", arguments: "{}" },
            },
          ],
        }
      : { content: "ok" };
    response.setHeader("content-type", "text/event-stream");
    const chunk = (choice: Json) =>
      response.write(
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "fake", choices: [{ index: 0, ...choice }] })}\n\n`,
      );
    chunk({ delta: { role: "assistant", ...delta }, finish_reason: null });
    chunk({ delta: {}, finish_reason: wantsJoin ? "tool_calls" : "stop" });
    const usage = {
      prompt_tokens: this.promptTokens,
      completion_tokens: 1,
      total_tokens: this.promptTokens + 1,
    };
    response.write(
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [], usage })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  }
}

// Run directly to try the extension by hand: bun test/fake-server.ts <port>
if (process.argv[1] === import.meta.filename) {
  const server = await new FakeServer().start(Number(process.argv[2] ?? 0));
  console.log(server.origin);
}
