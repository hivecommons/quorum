// Smoke-tests the release bundle from a directory with no node_modules:
//   node scripts/smoke.mjs dist/quorum.mjs [--with-davey]
// Checks `version`, then `serve`: /healthz, bearer auth, MCP initialize, tools/list and one
// tools/call, and whether the Discord runtime loads (it needs @snazzah/davey next to the bundle).
// Also checks that RNNoise, the Discord receive default, is inlined with its WASM and license
// notice, and the process wiring of src/bin.ts: a failed command exits non-zero, and SIGTERM
// closes the server and exits 0.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The tools docs/contract.md lists: join, leave, schedule, schedule.list, schedule.cancel, status, meeting.list, transcript.read, chat.read, chat.post, chat.edit, say, say.tone, say.cancel, say.prewarm, delete. */
const EXPECTED_TOOLS = 16;
const bundle = resolve(process.argv[2] ?? "dist/quorum.mjs");
const withDavey = process.argv.includes("--with-davey");
const dir = mkdtempSync(join(tmpdir(), "quorum-smoke-"));
const bin = join(dir, "quorum.mjs");
copyFileSync(bundle, bin);
if (withDavey) {
  // Install exactly the DAVE version the lockfile pins, as the hive image does.
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const version = lock.packages?.["node_modules/@snazzah/davey"]?.version;
  if (!version) throw new Error("cannot find the @snazzah/davey version in package-lock.json");
  execFileSync(
    "npm",
    ["install", "--prefix", dir, "--no-save", "--no-package-lock", `@snazzah/davey@${version}`],
    {
      stdio: "inherit",
    },
  );
}

function fail(msg) {
  console.error(`smoke: FAIL ${msg}`);
  process.exit(1);
}

// RNNoise must be inside quorum.mjs: its wrapper, its WASM (base64 "\0asm" v1) and the notice.
const text = readFileSync(bin, "utf8");
for (const marker of ["_rnnoise_process_frame", '"AGFzbQEAAAAB', "Xiph.Org Foundation"]) {
  if (!text.includes(marker)) fail(`bundle lacks RNNoise (${marker}); see scripts/bundle.mjs`);
}
console.log(`smoke: RNNoise inlined, bundle ${(statSync(bin).size / 1_048_576).toFixed(1)} MiB`);

const version = execFileSync(process.execPath, [bin, "version"], {
  cwd: dir,
  encoding: "utf8",
}).trim();
if (!/^\d+\.\d+\.\d+/.test(version)) fail(`version printed ${JSON.stringify(version)}`);
console.log(`smoke: version ${version}`);

const unconfigured = spawnSync(process.execPath, [bin, "serve"], {
  cwd: dir,
  env: { PATH: process.env.PATH },
  encoding: "utf8",
  timeout: 15_000,
});
if (unconfigured.status !== 1 || !unconfigured.stderr.includes("QUORUM_TOKEN_FILE"))
  fail(
    `serve without configuration exited ${unconfigured.signal ?? unconfigured.status}\n${unconfigured.stderr}`,
  );
console.log("smoke: serve without configuration exits 1");

const token = "smoke-token-0123456789";
writeFileSync(join(dir, "token"), token);
writeFileSync(join(dir, "discord"), "not-a-real-discord-token");
const PORT = 18765 + Math.floor(Math.random() * 1000);
const child = spawn(process.execPath, [bin, "serve"], {
  cwd: dir,
  env: {
    PATH: process.env.PATH,
    QUORUM_LISTEN: `127.0.0.1:${PORT}`,
    QUORUM_TOKEN_FILE: join(dir, "token"),
    QUORUM_DISCORD_TOKEN_FILE: join(dir, "discord"),
    QUORUM_TRANSCRIBE_URL: "http://127.0.0.1:9",
  },
  stdio: ["ignore", "inherit", "pipe"],
});
// A failed check exits this script at once; never leave the server running behind it.
process.on("exit", () => child.kill("SIGKILL"));
// "close" rather than "exit": it fires once stderr is drained, so `logs` is complete by then.
const closed = once(child, "close");
let logs = "";
child.stderr.on("data", (d) => (logs += d.toString()));
const base = `http://127.0.0.1:${PORT}`;

async function waitFor(pred, ms, what) {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > ms) fail(`timed out waiting for ${what}\n${logs}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

try {
  await waitFor(
    () =>
      fetch(`${base}/healthz`).then(
        (r) => r.ok,
        () => false,
      ),
    15_000,
    "/healthz",
  );
  if ((await fetch(`${base}/mcp`, { method: "POST" })).status !== 401)
    fail("unauthenticated /mcp was not 401");
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const init = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "smoke", version: "0" },
      },
    }),
  }).then((r) => r.json());
  if (init?.result?.serverInfo?.name !== "quorum") fail(`initialize: ${JSON.stringify(init)}`);
  const list = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  }).then((r) => r.json());
  const names = list?.result?.tools?.map((t) => t.name) ?? [];
  if (names.length !== EXPECTED_TOOLS) fail(`tools/list: ${JSON.stringify(names)}`);
  console.log(`smoke: MCP ok, tools ${names.join(", ")}`);
  // One real tool call through the built bundle: meeting.status on an id that cannot exist needs
  // no Discord or Vexa upstream and must answer the contract's not_found error envelope
  // ({ok:false, error:{code:"not_found"}}) — the shape test/helpers/harness.ts asserts in-process.
  const call = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "meeting.status", arguments: { meeting_id: "m_smoke00000" } },
    }),
  }).then((r) => r.json());
  const envelope = call?.result?.structuredContent;
  if (
    call?.error ||
    call?.result?.isError !== true ||
    envelope?.ok !== false ||
    envelope?.error?.code !== "not_found"
  )
    fail(`tools/call meeting.status: ${JSON.stringify(call)}`);
  console.log(`smoke: tools/call ok, ${envelope.error.code} for an unknown meeting id`);
  // A pending scheduled join makes close() observable: shutdown logs the joins it drops.
  const scheduled = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "meeting.schedule",
        arguments: { platform: "companion", display_name: "smoke", at: "2099-01-01T00:00:00Z" },
      },
    }),
  }).then((r) => r.json());
  if (scheduled?.result?.structuredContent?.ok !== true)
    fail(`tools/call meeting.schedule: ${JSON.stringify(scheduled)}`);
  const expected = withDavey ? "discord login failed" : "discord disabled";
  await waitFor(() => logs.includes(expected), 30_000, `log line "${expected}"`);
  console.log(
    `smoke: Discord runtime ${withDavey ? "loaded (login refused the fake token)" : "disabled without @snazzah/davey, as documented"}`,
  );
} finally {
  child.kill("SIGTERM");
}
// unref: the running child keeps the loop alive, so the timer must not outlive a clean exit.
setTimeout(() => fail(`serve still running 15 s after SIGTERM\n${logs}`), 15_000).unref();
const [code, signal] = await closed;
if (code !== 0) fail(`serve exited ${signal ?? code} on SIGTERM\n${logs}`);
if (!logs.includes("scheduled joins dropped at shutdown"))
  fail(`serve exited on SIGTERM without running close()\n${logs}`);
console.log("smoke: SIGTERM closed the server, exit 0");
console.log("smoke: PASS");
