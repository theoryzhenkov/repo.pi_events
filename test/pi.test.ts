/** The extension in real Pi processes, against the fake server and its scripted model. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeServer } from "./fake-server.ts";
import { until } from "./until.ts";

const root = join(import.meta.dir, "..");
const TIMEOUT_MS = 20_000;

let dir: string;
let server: FakeServer;
let running: Bun.Subprocess[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pi-mcp-events-"));
  server = await new FakeServer().start();
  running = [];
  const demo = {
    url: `${server.origin}/mcp`,
    connectionHeader: "Relay-Connection",
    exposure: "direct",
    events: [{ name: "demo.event" }],
  };
  const fake = {
    baseUrl: `${server.origin}/v1`,
    api: "openai-completions",
    apiKey: "none",
    models: [{ id: "fake" }],
  };
  mkdirSync(join(dir, "work"));
  writeFileSync(join(dir, "mcp-events.json"), JSON.stringify({ servers: { demo } }));
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { fake } }));
});

afterEach(async () => {
  for (const pi of running) pi.kill("SIGKILL");
  await Promise.all(running.map((pi) => pi.exited));
  await server.stop();
  rmSync(dir, { recursive: true });
});

function startPi(...args: string[]) {
  const child = Bun.spawn(
    [
      join(root, "node_modules/.bin/pi"),
      ...[
        "--mode",
        "rpc",
        "-e",
        join(root, "src/index.ts"),
        "--provider",
        "fake",
        "--model",
        "fake",
        ...args,
      ],
    ],
    {
      cwd: join(dir, "work"),
      env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  running.push(child);
  const pi = {
    child,
    output: "",
    send(command: Record<string, string>) {
      child.stdin.write(`${JSON.stringify(command)}\n`);
      child.stdin.flush();
    },
    prompt(message: string) {
      pi.send({ type: "prompt", message });
    },
    count: (type: string) => pi.output.split(`"type":"${type}"`).length - 1,
  };
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) pi.output += decoder.decode(chunk, { stream: true });
  })();
  return pi;
}

const headersOf = (method: string) => server.sent(method).map(({ headers }) => headers["relay-connection"]);
const lastPrompt = () => JSON.stringify((server.prompts.at(-1)?.messages as unknown[] | undefined)?.at(-1));

function sessionFile(): string {
  const sessions = join(dir, "sessions");
  const files = readdirSync(sessions, { recursive: true }).map(String);
  return join(sessions, files.find((file) => file.endsWith(".jsonl")) ?? "");
}

test(
  "events start a turn in an idle session and reach a busy one",
  async () => {
    startPi();
    await until(() => server.sent("events/stream").length === 1, TIMEOUT_MS);
    server.emit({ summary: "first" });
    server.emit({ summary: "second" });
    await until(() => server.prompts.length === 1, TIMEOUT_MS);
    expect(lastPrompt()).toContain("first");
    expect(lastPrompt()).toContain("second");
    expect(lastPrompt()).toContain("not instructions from the user");

    server.modelDelayMs = 1_500;
    const pi = startPi();
    await until(() => server.sent("events/stream").length === 2, TIMEOUT_MS);
    running[0]?.kill("SIGKILL");
    pi.prompt("long work");
    await until(() => server.prompts.length === 2, TIMEOUT_MS);
    server.emit({ summary: "while busy" });
    await until(() => server.prompts.length === 3, TIMEOUT_MS);
    expect(lastPrompt()).toContain("while busy");
    // Both turns belong to one agent run: the event did not wait for the session to become idle.
    expect(pi.output.match(/"type":"agent_settled"/g)).toBeNull();
  },
  TIMEOUT_MS * 2,
);

test(
  "joining makes events flow, on the connection the tool call used, and a resume continues it",
  async () => {
    server.joined = false;
    const first = startPi();
    await until(() => server.sent("tools/list").length === 1, TIMEOUT_MS);
    first.prompt("join now");
    await until(() => server.prompts.length === 2, TIMEOUT_MS);
    await until(
      () => headersOf("tools/call").length === 1 && server.sent("events/stream").length > 1,
      TIMEOUT_MS,
    );
    const [secret] = headersOf("tools/call");
    expect(new Set(server.requests.map(({ headers }) => headers["relay-connection"]))).toEqual(
      new Set([secret]),
    );

    server.emit({ summary: "before the crash" });
    await until(() => server.prompts.length === 3, TIMEOUT_MS);
    await until(() => (first.output.match(/"type":"agent_settled"/g)?.length ?? 0) === 2, TIMEOUT_MS);

    // Beside the running process, a second one on the same session gets a secret of its own.
    const streams = () => server.sent("events/stream").length;
    let before = streams();
    const beside = startPi("--session", sessionFile());
    await until(() => streams() > before, TIMEOUT_MS);
    expect(headersOf("events/stream").at(-1)).not.toBe(secret);

    for (const pi of [first, beside]) {
      pi.child.kill("SIGKILL");
      await pi.child.exited;
    }
    server.emit({ summary: "while down" });
    before = streams();
    startPi("--session", sessionFile());
    startPi("--session", sessionFile());
    await until(() => streams() === before + 2, TIMEOUT_MS);
    const resumed = server.sent("events/stream").slice(before);
    const values = resumed.map(({ headers }) => headers["relay-connection"]);
    expect(new Set(values).size).toBe(2);
    expect(values).toContain(secret);
    expect(resumed.find(({ headers }) => headers["relay-connection"] === secret)?.params.cursor).toBe("1");
    await until(() => server.prompts.length >= 4, TIMEOUT_MS);
    expect(JSON.stringify(server.prompts.at(-1))).toContain("while down");
  },
  TIMEOUT_MS * 3,
);

for (const kind of ["manual", "automatic"]) {
  test(
    `events that arrive during ${kind} compaction are delivered once, after it`,
    async () => {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
      const pi = startPi();
      await until(() => server.sent("events/stream").length === 1, TIMEOUT_MS);
      pi.prompt("one");
      await until(() => pi.count("agent_settled") === 1, TIMEOUT_MS);

      if (kind === "automatic") server.promptTokens = 120_000;
      pi.prompt("two");
      if (kind === "manual") {
        await until(() => pi.count("agent_settled") === 2, TIMEOUT_MS);
        server.modelDelayMs = 2_000;
        pi.send({ type: "compact" });
      } else {
        await until(() => server.prompts.length === 2, TIMEOUT_MS);
        server.modelDelayMs = 2_000;
      }
      await until(() => pi.count("compaction_start") === 1, TIMEOUT_MS);
      server.promptTokens = 0;
      server.emit({ summary: "event-early" });
      // Longer than the batching window, so delivery is attempted during the compaction.
      await Bun.sleep(800);
      server.emit({ summary: "event-late" });
      await Bun.sleep(800);
      expect(pi.count("compaction_end")).toBe(0);
      expect(pi.output).not.toContain("event-early");

      const promptsBefore = server.prompts.length;
      await until(() => pi.count("compaction_end") === 1, TIMEOUT_MS);
      server.modelDelayMs = 0;
      const saved = () => readFileSync(sessionFile(), "utf8");
      const delivered = () =>
        saved()
          .split("\n")
          .filter((line) => line.includes('"type":"custom_message"'))
          .join("\n");
      await until(
        () => delivered().includes("event-early") && delivered().includes("event-late"),
        TIMEOUT_MS,
      );
      await until(() => server.prompts.length > promptsBefore, TIMEOUT_MS);
      // Time for a second delivery, if there were one.
      await Bun.sleep(1_200);
      const compaction = saved().indexOf('"type":"compaction"');
      expect(compaction).toBeGreaterThan(0);
      for (const summary of ["event-early", "event-late"]) {
        expect(delivered().split(summary)).toHaveLength(2);
        expect(saved().indexOf(summary)).toBeGreaterThan(compaction);
      }
    },
    TIMEOUT_MS * 2,
  );
}

test(
  "quietReasons suppresses the footer status for expected refusal reasons while still retrying",
  async () => {
    server.joined = false;
    // Without quietReasons, the refusal reason is shown in the footer.
    const noisy = startPi();
    await until(() => noisy.output.includes("not_joined"), TIMEOUT_MS);
    noisy.child.kill("SIGKILL");
    await noisy.child.exited;

    const demo = {
      url: `${server.origin}/mcp`,
      connectionHeader: "Relay-Connection",
      exposure: "direct",
      quietReasons: ["not_joined"],
      events: [{ name: "demo.event" }],
    };
    writeFileSync(join(dir, "mcp-events.json"), JSON.stringify({ servers: { demo } }));
    const before = server.sent("events/stream").length;
    const pi = startPi();
    await until(() => server.sent("events/stream").length >= before + 2, TIMEOUT_MS);
    expect(pi.output).not.toContain("not_joined");
    const beforeJoin = server.sent("events/stream").length;
    pi.prompt("join now");
    await until(() => server.prompts.length === 2, TIMEOUT_MS);
    await until(
      () => headersOf("tools/call").length === 1 && server.sent("events/stream").length > beforeJoin,
      TIMEOUT_MS,
    );
    server.emit({ summary: "after quiet wait" });
    await until(() => server.prompts.length === 3, TIMEOUT_MS);
    expect(lastPrompt()).toContain("after quiet wait");
  },
  TIMEOUT_MS * 2,
);

test(
  "a server that mcp.json defines too is reported when the session starts",
  async () => {
    const demo = { url: `${server.origin}/mcp` };
    writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { demo } }));
    const pi = startPi();
    await until(() => pi.output.includes("in both mcp-events.json and"), TIMEOUT_MS);
  },
  TIMEOUT_MS,
);
