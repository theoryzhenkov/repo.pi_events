import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { McpServerConfig } from "@earendil-works/pi-coding-agent";
import { isObject, type JsonObject } from "./client.ts";

export interface ServerConfig {
  name: string;
  url: string;
  /** As written; see `resolveHeaders`. */
  headers: Record<string, string>;
  /** Header that carries this session's secret, if the server wants one. */
  connectionHeader: string | undefined;
  /** Server refusal reasons to retry silently without showing a footer status. */
  quietReasons: string[];
  events: { name: string; arguments?: JsonObject }[];
  /** Everything else, handed to Pi's MCP client. */
  mcp: Omit<Extract<McpServerConfig, { url: string }>, "headers">;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every((item) => typeof item === "string");
}

function readServer(name: string, value: unknown): ServerConfig {
  const fail = (problem: string) => new Error(`server "${name}": ${problem}`);
  if (!isObject(value)) throw fail("must be an object");
  const { events, connectionHeader, quietReasons = [], headers = {}, ...mcp } = value;
  if (typeof mcp.url !== "string") throw fail("url must be a string");
  if (!isStringRecord(headers)) throw fail("headers must map names to strings");
  if (connectionHeader !== undefined && typeof connectionHeader !== "string") {
    throw fail("connectionHeader must be a string");
  }
  if (!Array.isArray(quietReasons) || !quietReasons.every((item) => typeof item === "string")) {
    throw fail("quietReasons must be a list of strings");
  }
  if (!Array.isArray(events) || events.length === 0) throw fail("events must be a non-empty list");
  return {
    name,
    url: mcp.url,
    headers,
    connectionHeader,
    quietReasons,
    events: events.map((event: unknown) => {
      if (!isObject(event) || typeof event.name !== "string") throw fail("each event needs a name");
      if (event.arguments === undefined) return { name: event.name };
      if (!isObject(event.arguments)) throw fail("event arguments must be an object");
      return { name: event.name, arguments: event.arguments };
    }),
    // Pi validates these fields when the server is registered.
    mcp: { ...mcp, url: mcp.url, protocol: "2026-07-28" },
  };
}

export function loadConfig(path: string): ServerConfig[] {
  if (!existsSync(path)) return [];
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isObject(value) || !isObject(value.servers)) throw new Error('expected { "servers": { ... } }');
  return Object.entries(value.servers).map(([name, server]) => readServer(name, server));
}

/**
 * Which of our servers an `mcp.json` defines too. Pi then uses that definition, whose tool calls lack our
 * connection header, and says so only in `/mcp`. Names that differ in `-` and `_` are the same server to Pi.
 */
export function findOverridden(names: string[], mcpJsonPaths: string[]): { name: string; path: string }[] {
  const normalize = (name: string) => name.replaceAll("-", "_");
  return mcpJsonPaths.filter(existsSync).flatMap((path) => {
    const value: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (!isObject(value) || !isObject(value.mcpServers)) return [];
    const defined = Object.entries(value.mcpServers)
      .filter(([, server]) => isObject(server) && ("url" in server || "command" in server))
      .map(([name]) => normalize(name));
    return names.filter((name) => defined.includes(normalize(name))).map((name) => ({ name, path }));
  });
}

function commandOutput(command: string): string {
  // stderr is dropped and the error is our own, so that neither puts a secret on screen.
  let output = "";
  try {
    output = execSync(command, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
  } catch {}
  if (!output) throw new Error(`header command failed or printed nothing: ${command}`);
  return output;
}

/** Header values as Pi's MCP client reads them: `!command` is its output, `${NAME}` an environment variable. */
export function resolveHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      value.startsWith("!")
        ? commandOutput(value.slice(1))
        : value.replace(/\$\{(\w+)\}/g, (_, variable: string) => {
            const resolved = process.env[variable];
            if (!resolved) throw new Error(`environment variable ${variable} is not set`);
            return resolved;
          }),
    ]),
  );
}
