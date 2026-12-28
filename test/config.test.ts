import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findOverridden, loadConfig, resolveHeaders } from "../src/config.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-mcp-events-"));
});
afterEach(() => rmSync(dir, { recursive: true }));

function write(name: string, value: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

test("a missing file means no servers", () => {
  expect(loadConfig(join(dir, "none.json"))).toEqual([]);
});

test("fields we do not use are passed to Pi's MCP client", () => {
  const events = [{ name: "e", arguments: { a: 1 } }];
  const path = write("c.json", { servers: { s: { url: "http://x/mcp", exposure: "direct", events } } });
  expect(loadConfig(path)).toEqual([
    {
      name: "s",
      url: "http://x/mcp",
      headers: {},
      connectionHeader: undefined,
      quietReasons: [],
      events,
      mcp: { url: "http://x/mcp", exposure: "direct", protocol: "2026-07-28" },
    },
  ]);
});

test("quietReasons is validated and not forwarded to Pi's MCP client", () => {
  const events = [{ name: "e" }];
  const path = write("q.json", {
    servers: { s: { url: "http://x/mcp", quietReasons: ["not_joined"], events } },
  });
  expect(loadConfig(path)).toEqual([
    {
      name: "s",
      url: "http://x/mcp",
      headers: {},
      connectionHeader: undefined,
      quietReasons: ["not_joined"],
      events,
      mcp: { url: "http://x/mcp", protocol: "2026-07-28" },
    },
  ]);
  const bad = write("bad.json", {
    servers: { s: { url: "http://x/mcp", quietReasons: [1], events } },
  });
  expect(() => loadConfig(bad)).toThrow('server "s": quietReasons must be a list of strings');
});

test("a server without events is rejected by name", () => {
  const path = write("c.json", { servers: { s: { url: "http://x/mcp" } } });
  expect(() => loadConfig(path)).toThrow('server "s": events must be a non-empty list');
});

test("headers take values from the environment, and a missing variable is an error", () => {
  const home = process.env.HOME ?? "";
  expect(resolveHeaders({ A: "Bearer $" + "{HOME}" })).toEqual({ A: `Bearer ${home}` });
  expect(() => resolveHeaders({ A: "$" + "{PI_MCP_EVENTS_UNSET}" })).toThrow(
    "PI_MCP_EVENTS_UNSET is not set",
  );
});

test("a header can be the output of a command, and a failing command is an error", () => {
  expect(resolveHeaders({ A: "!echo Bearer $(echo abc)" })).toEqual({ A: "Bearer abc" });
  expect(() => resolveHeaders({ A: "!exit 1" })).toThrow("header command failed");
  expect(() => resolveHeaders({ A: "!true" })).toThrow("printed nothing");
});

test("a server that mcp.json defines too is found, whatever its dashes", () => {
  const path = write("mcp.json", {
    mcpServers: { "my-relay": { url: "http://x" }, other: { enabled: false } },
  });
  expect(findOverridden(["my_relay", "other", "third"], [path, join(dir, "none.json")])).toEqual([
    { name: "my_relay", path },
  ]);
});
