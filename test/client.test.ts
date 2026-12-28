import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventsRpcError, Subscription, type SubscriptionOptions, type Update } from "../src/client.ts";
import { FakeServer } from "./fake-server.ts";
import { until } from "./until.ts";

let server: FakeServer;
let subscription: Subscription | undefined;
let updates: Update[];
let errors: string[];
let errorObjects: Error[];

beforeEach(async () => {
  server = await new FakeServer().start();
  updates = [];
  errors = [];
  errorObjects = [];
});

afterEach(async () => {
  subscription?.close();
  await server.stop();
});

function subscribe(options: Partial<SubscriptionOptions> = {}): void {
  subscription = new Subscription({
    endpoint: { url: `${server.origin}/mcp`, headers: { "Relay-Connection": "secret" } },
    name: "demo.event",
    onUpdate: (update) => updates.push(update),
    onStatus: (error) => {
      if (!error) return;
      errors.push(error.message);
      errorObjects.push(error);
    },
    backoff: { initialMs: 10, maxMs: 40 },
    ...options,
  });
}

const ids = () => updates.flatMap((update) => update.events.map((event) => event.eventId));

test("push is preferred and delivers events live, with the configured header on every request", async () => {
  subscribe();
  await until(() => updates.length === 1);
  server.emit({ n: 1 });
  await until(() => ids().length === 1);
  expect(updates.at(-1)).toMatchObject({ cursor: "1", events: [{ eventId: "event-1", data: { n: 1 } }] });
  expect(server.sent("events/poll")).toHaveLength(0);
  expect(server.requests.every(({ headers }) => headers["relay-connection"] === "secret")).toBe(true);
});

test("poll is used when the server offers no push, and drains pages before waiting", async () => {
  server.delivery = ["poll"];
  server.pageSize = 1;
  server.emit({ n: 1 });
  server.emit({ n: 2 });
  subscribe({ cursor: "0" });
  await until(() => ids().length === 2);
  expect(ids()).toEqual(["event-1", "event-2"]);
  expect(server.sent("events/poll").map(({ params }) => params.cursor)).toEqual(["0", "1"]);
  server.emit({ n: 3 });
  await until(() => ids().length === 3);
  expect(server.sent("events/stream")).toHaveLength(0);
});

test("a dropped stream resumes from the last cursor without losing events", async () => {
  subscribe();
  await until(() => updates.length === 1);
  server.emit({ n: 1 });
  await until(() => ids().length === 1);
  server.dropStreams();
  server.emit({ n: 2 });
  await until(() => ids().length === 2);
  expect(ids()).toEqual(["event-1", "event-2"]);
  expect(server.sent("events/stream").map(({ params }) => params.cursor)).toEqual([undefined, "1"]);
});

test("a silent stream is given up and reopened", async () => {
  server.heartbeatMs = 10;
  subscribe();
  await until(() => updates.length > 2);
  server.muted = true;
  await until(() => server.sent("events/stream").length > 1);
  expect(errors).toContain("server went silent");
});

test("a pruned cursor reports truncation and continues from the fresh one", async () => {
  for (const n of [1, 2, 3]) server.emit({ n });
  server.oldest = 2;
  subscribe({ cursor: "0" });
  await until(() => ids().length === 1);
  expect(updates[0]).toEqual({ events: [], truncated: true, cursor: "2" });
  expect(ids()).toEqual(["event-3"]);
});

test("a poll reports truncation too", async () => {
  server.delivery = ["poll"];
  for (const n of [1, 2]) server.emit({ n });
  server.oldest = 1;
  subscribe({ cursor: "0" });
  await until(() => updates.length === 1);
  expect(updates[0]).toMatchObject({ truncated: true, cursor: "2", events: [{ eventId: "event-2" }] });
});

for (const delivery of ["push", "poll"]) {
  test(`"not joined yet" on ${delivery} is retried with capped backoff until it works`, async () => {
    server.delivery = [delivery];
    server.joined = false;
    subscribe();
    await until(() => errors.length >= 5);
    expect(new Set(errors)).toEqual(new Set(["Events access forbidden (not_joined)"]));
    expect(
      errorObjects.every((error) => error instanceof EventsRpcError && error.reason === "not_joined"),
    ).toBe(true);
    server.joined = true;
    await until(() => updates.length === 1);
  });
}

test("retry() cuts the wait short", async () => {
  server.joined = false;
  subscribe({ backoff: { initialMs: 60_000, maxMs: 60_000 } });
  await until(() => errors.length === 1);
  server.joined = true;
  subscription?.retry();
  await until(() => updates.length === 1);
});

test("a stream the server terminates is opened again", async () => {
  subscribe();
  await until(() => updates.length === 1);
  server.terminate();
  await until(() => server.sent("events/stream").length === 2);
  expect(errors).toEqual(["Events access forbidden (not_joined)"]);
});

test("close stops retrying", async () => {
  server.joined = false;
  subscribe();
  await until(() => errors.length === 1);
  subscription?.close();
  await Bun.sleep(50);
  const count = server.requests.length;
  await Bun.sleep(100);
  expect(server.requests).toHaveLength(count);
});

test("arguments travel in the headers their schema names", async () => {
  server.inputSchema = {
    type: "object",
    properties: { region: { type: "string", "x-mcp-header": "Region" }, plain: { type: "string" } },
  };
  subscribe({ arguments: { region: "Zürich", plain: "x" } });
  await until(() => updates.length === 1);
  const headers = server.sent("events/stream")[0]?.headers;
  expect(headers?.["mcp-param-region"]).toBe("=?base64?WsO8cmljaA==?=");
  expect(headers).not.toHaveProperty("mcp-param-plain");
});
