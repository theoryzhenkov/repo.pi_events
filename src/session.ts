/** What must outlive a restart, kept in the Pi session: the connection secret, cursors and delivered event ids. */

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { isObject, type JsonObject } from "./client.ts";

export const ENTRY_TYPE = "mcp-events";

/** Written by each process that takes over a connection. The secret stays with its session id and process. */
interface Claim {
  connection: string;
  secret: string;
  sessionId: string;
  pid: number;
}

/** Progress of a connection: the `details` of delivered messages, and entries for quiet progress. */
export interface Progress {
  connection: string;
  cursors: Record<string, string>;
  seen: string[];
}

export interface Connection {
  id: string;
  cursors: Record<string, string>;
  seen: string[];
  /** The secret header value for one server. Servers get different values, so none can pose as us to another. */
  headerFor(server: string): string;
}

export interface SessionStore {
  sessionId: string;
  /** Undefined for sessions that are not saved. */
  file: string | undefined;
  entries: readonly unknown[];
  append(data: Claim | Progress): void;
}

/** Our data in a session entry, whether a plain entry or a delivered message. */
function payload(entry: unknown): JsonObject | undefined {
  if (!isObject(entry) || entry.customType !== ENTRY_TYPE) return undefined;
  const data = entry.type === "custom" ? entry.data : entry.details;
  return isObject(data) ? data : undefined;
}

function claimsIn(entries: readonly unknown[], sessionId: string): Claim[] {
  return entries.flatMap((entry) => {
    const data = payload(entry);
    if (data === undefined || data.sessionId !== sessionId) return [];
    const { connection, secret, pid } = data;
    if (typeof connection !== "string" || typeof secret !== "string" || typeof pid !== "number") return [];
    return [{ connection, secret, sessionId, pid }];
  });
}

/** Our entries in the file. Like Pi when it loads a session, this skips lines that a crash cut short. */
function readEntries(file: string): unknown[] {
  const lines = readFileSync(file, "utf8").split("\n");
  return parseSessionEntries(lines.filter((line) => line.includes(ENTRY_TYPE)).join("\n"));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

/**
 * The connection this process held before, or else the oldest whose process is gone: opening a session twice for
 * a moment must not replace the connection it has used all along.
 */
function findFree(claims: Claim[], pid: number): Claim | undefined {
  const holders = [...new Map(claims.map((claim) => [claim.connection, claim])).values()];
  return holders.find((claim) => claim.pid === pid) ?? holders.find((claim) => !isAlive(claim.pid));
}

/**
 * Take over a connection of this session that no process holds, or start a new one. Forks carry another session
 * id, so they never take over their parent's. When two processes resume the session at once, both may pick the
 * same connection: appends are ordered, and the first claim after the ones both had seen wins.
 */
export function openConnection(store: SessionStore, pid: number = process.pid): Connection {
  const claims = claimsIn(store.entries, store.sessionId);
  const free = findFree(claims, pid);
  let claim: Claim | undefined;
  if (free) {
    claim = { ...free, pid };
    store.append(claim);
    if (store.file !== undefined && existsSync(store.file)) {
      const winner = claimsIn(readEntries(store.file), store.sessionId)[claims.length];
      if (winner?.pid !== pid) claim = undefined;
    }
  }
  if (!claim) {
    claim = {
      connection: randomUUID(),
      secret: randomBytes(32).toString("hex"),
      sessionId: store.sessionId,
      pid,
    };
    store.append(claim);
  }

  const { connection, secret } = claim;
  const cursors: Record<string, string> = {};
  const seen: string[] = [];
  for (const entry of store.entries) {
    const data = payload(entry);
    if (data?.connection !== connection || !isObject(data.cursors) || !Array.isArray(data.seen)) continue;
    Object.assign(cursors, data.cursors);
    seen.push(...data.seen);
  }
  return {
    id: connection,
    cursors,
    seen,
    headerFor: (server) => createHmac("sha256", secret).update(server).digest("hex"),
  };
}
