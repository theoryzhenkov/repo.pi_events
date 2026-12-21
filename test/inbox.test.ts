import { afterEach, expect, test } from "bun:test";
import type { Update } from "../src/client.ts";
import { type Batch, Inbox } from "../src/inbox.ts";
import { until } from "./until.ts";

const source = { server: "demo", event: "demo.event" };
let inbox: Inbox;
afterEach(() => inbox.close());

function setup(options: { saved?: { cursors: Record<string, string>; seen: string[] } } = {}) {
  const batches: Batch[] = [];
  const pi = { accepts: true };
  inbox = new Inbox(
    (batch) => {
      if (pi.accepts) batches.push(batch);
      return pi.accepts;
    },
    options.saved ?? { cursors: {}, seen: [] },
    20,
  );
  return { batches, pi };
}

function update(cursor: string, ...eventIds: string[]): Update {
  const events = eventIds.map((eventId) => ({ eventId, name: "demo.event", timestamp: "t", data: {} }));
  return { events, cursor, truncated: false };
}

const ids = (batch: Batch | undefined) =>
  batch?.items.map((item) => ("eventId" in item ? item.eventId : "gap"));

test("events that arrive close together form one batch with the last cursor", async () => {
  const { batches } = setup();
  inbox.receive("k", source, update("1", "a"));
  inbox.receive("k", source, update("2", "b"));
  await until(() => batches.length > 0);
  expect(batches).toHaveLength(1);
  expect(ids(batches[0])).toEqual(["a", "b"]);
  expect(batches[0]?.cursors).toEqual({ k: "2" });
});

test("an event id is delivered once per subscription, also across a restart", async () => {
  const { batches } = setup();
  inbox.receive("k", source, update("1", "a", "a"));
  inbox.receive("other", source, update("1", "a"));
  await until(() => batches.length === 1);
  expect(ids(batches[0])).toEqual(["a", "a"]);

  const seen = batches[0]?.seen ?? [];
  inbox.close();
  const restarted = setup({ saved: { cursors: {}, seen } });
  inbox.receive("k", source, update("2", "a", "b"));
  await until(() => restarted.batches.length === 1);
  expect(ids(restarted.batches[0])).toEqual(["b"]);
});

test("truncation is an item of its own, ahead of the events after it", async () => {
  const { batches } = setup();
  inbox.receive("k", source, { ...update("5", "a"), truncated: true });
  await until(() => batches.length === 1);
  expect(ids(batches[0])).toEqual(["gap", "a"]);
});

test("while a batch is unconfirmed, later events wait and then go out together", async () => {
  const { batches } = setup();
  inbox.receive("k", source, update("1", "a"));
  await until(() => batches.length === 1);
  inbox.receive("k", source, update("2", "b"));
  await Bun.sleep(40);
  inbox.receive("k", source, update("3", "c"));
  expect(batches).toHaveLength(1);
  inbox.confirm();
  await until(() => batches.length === 2);
  expect(ids(batches[1])).toEqual(["b", "c"]);
});

test("a dropped or refused batch is offered again", async () => {
  const { batches, pi } = setup();
  pi.accepts = false;
  inbox.receive("k", source, update("1", "a"));
  await Bun.sleep(50);
  pi.accepts = true;
  await until(() => batches.length === 1);
  inbox.requeue();
  await until(() => batches.length === 2);
  expect(ids(batches[1])).toEqual(["a"]);
});

test("cursors are settled only when nothing is waiting to be delivered", async () => {
  const { batches } = setup();
  inbox.receive("k", source, update("1"));
  expect(inbox.settledCursors()).toEqual({ k: "1" });
  inbox.receive("k", source, update("2", "a"));
  expect(inbox.settledCursors()).toBeUndefined();
  await until(() => batches.length === 1);
  expect(inbox.settledCursors()).toBeUndefined();
  inbox.confirm();
  expect(inbox.settledCursors()).toEqual({ k: "2" });
});
