import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ENTRY_TYPE, openConnection, type SessionStore } from "../src/session.ts";

/** No process has these ids: they are above the limit of every platform we run on. */
const EXITED = 2 ** 30;
const OTHER_EXITED = EXITED + 1;

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-mcp-events-"));
  file = join(dir, "session.jsonl");
  writeFileSync(file, "");
});
afterEach(() => rmSync(dir, { recursive: true }));

/** A process that loaded the session file now. */
function load(sessionId = "session"): SessionStore {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const entries = lines.map((line): unknown => JSON.parse(line));
  return {
    sessionId,
    file,
    entries,
    append(data) {
      const entry = { type: "custom", customType: ENTRY_TYPE, data };
      entries.push(entry);
      appendFileSync(file, `${JSON.stringify(entry)}\n`);
    },
  };
}

test("a restart resumes the connection with its cursors and delivered ids", () => {
  const first = openConnection(load(), EXITED);
  const store = load();
  store.append({ connection: first.id, cursors: { k: "1" }, seen: ["a"] });
  const details = { connection: first.id, cursors: { k: "2" }, seen: ["b"] };
  const message = { type: "custom_message", customType: ENTRY_TYPE, content: "", details };
  appendFileSync(file, `${JSON.stringify(message)}\n`);

  const second = openConnection(load());
  expect(second.headerFor("s")).toBe(first.headerFor("s"));
  expect(second.cursors).toEqual({ k: "2" });
  expect(second.seen).toEqual(["a", "b"]);
});

test("a fork gets its own secret and starts without its parent's cursors", () => {
  const parent = openConnection(load(), EXITED);
  load().append({ connection: parent.id, cursors: { k: "1" }, seen: [] });
  const fork = openConnection(load("fork"));
  expect(fork.headerFor("s")).not.toBe(parent.headerFor("s"));
  expect(fork.cursors).toEqual({});
});

test("a process does not take the connection of one that still runs", () => {
  const running = openConnection(load(), process.ppid);
  const other = openConnection(load());
  expect(other.headerFor("s")).not.toBe(running.headerFor("s"));
});

test("two processes that resume the session at once end up with different secrets", () => {
  const before = openConnection(load(), EXITED);
  const [a, b] = [load(), load()];
  const first = openConnection(a, OTHER_EXITED);
  const second = openConnection(b);
  expect(first.headerFor("s")).toBe(before.headerFor("s"));
  expect(second.headerFor("s")).not.toBe(before.headerFor("s"));
});

test("a crashed process does not keep its connection, even if another ran beside it", async () => {
  const child = Bun.spawn(["sleep", "60"]);
  const crashing = openConnection(load(), child.pid);
  // Started beside it, so it has its own connection, and keeps running.
  const beside = openConnection(load(), process.ppid);
  expect(beside.headerFor("s")).not.toBe(crashing.headerFor("s"));
  child.kill("SIGKILL");
  await child.exited;
  expect(openConnection(load()).headerFor("s")).toBe(crashing.headerFor("s"));
});

test("once both are gone, the session goes back to its original connection", async () => {
  const child = Bun.spawn(["sleep", "60"]);
  const original = openConnection(load(), child.pid);
  openConnection(load(), EXITED);
  child.kill("SIGKILL");
  await child.exited;
  expect(openConnection(load()).headerFor("s")).toBe(original.headerFor("s"));
});

test("a claim cut short by a crash is skipped, and the first new claim still wins", () => {
  const header = {
    type: "session",
    version: 3,
    id: "session",
    timestamp: new Date().toISOString(),
    cwd: dir,
  };
  writeFileSync(file, `${JSON.stringify(header)}\n`);
  const before = openConnection(load(), EXITED);
  const claim = readFileSync(file, "utf8").trim().split("\n").at(-1) ?? "";
  appendFileSync(file, claim.slice(0, -20));

  // Loaded and written by Pi itself, which decides what counts as an entry.
  const open = (): SessionStore => {
    const manager = SessionManager.open(file, dir);
    return {
      sessionId: manager.getSessionId(),
      file,
      entries: manager.getEntries(),
      append: (data) => void manager.appendCustomEntry(ENTRY_TYPE, data),
    };
  };
  const [a, b] = [open(), open()];
  expect(openConnection(a, OTHER_EXITED).headerFor("s")).toBe(before.headerFor("s"));
  expect(openConnection(b).headerFor("s")).not.toBe(before.headerFor("s"));
});

test("each server gets its own header value", () => {
  const connection = openConnection(load());
  expect(connection.headerFor("a")).not.toBe(connection.headerFor("b"));
});
