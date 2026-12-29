// Load run for the QUORUM_MAX_MEETINGS envelope (#451; runbooks/meeting-envelope.md). Linux only
// (memory and CPU are read from /proc). After `npm run build`:
//   npm run load:meetings -- [--meetings 5,10,20,40,80] [--line-ms 25] [--line-chars 200]
//     [--buffer 2000] [--window-s 30] [--bundle dist/quorum.mjs]
// For each meeting count it starts scripts/dev-fake-vexa.mjs and a fresh quorum, joins that many
// meetings at once (raising the cap when the count is above it), waits until every transcript
// buffer is full, then measures for --window-s while one consumer follows /events and calls
// tools. It first checks where the unconfigured cap refuses a join. Exit 1 when a check fails.
// Only the Vexa platforms are exercised: no Discord or companion audio, TTS or transcription.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, URL } from "node:url";
import { parseArgs, TextDecoder } from "node:util";

const { values } = parseArgs({
  options: {
    meetings: { type: "string", default: "5,10,20,40,80" },
    "line-ms": { type: "string", default: "25" },
    "line-chars": { type: "string", default: "200" },
    buffer: { type: "string", default: "2000" },
    "window-s": { type: "string", default: "30" },
    bundle: { type: "string", default: "dist/quorum.mjs" },
  },
});
const LEVELS = values.meetings.split(",").map(Number);
const LINE_MS = Number(values["line-ms"]);
const LINE_CHARS = Number(values["line-chars"]);
const BUFFER = Number(values.buffer);
const WINDOW_MS = Number(values["window-s"]) * 1000;
const BUNDLE = resolve(values.bundle);
const FAKE = fileURLToPath(new URL("./dev-fake-vexa.mjs", import.meta.url));
const TOOL_PAUSE_MS = 50;
const FULL_READ_EVERY_MS = 1000;
/** Where the search for the default cap gives up. */
const CAP_SEARCH_LIMIT = 200;
/** /proc/<pid>/stat counts CPU time in USER_HZ ticks, 100 a second on Linux. */
const TICK_MS = 10;

const dir = mkdtempSync(join(tmpdir(), "quorum-load-"));
const TOKEN = "load-token-0123456789";
writeFileSync(join(dir, "token"), TOKEN);
writeFileSync(join(dir, "vexa-key"), "dev-key");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (ok, what) => ok || failures.push(what);

async function until(pred, ms, what) {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** Spawns a node script and resolves once a line of its output matches `ready`. */
function start(args, env, ready, onLine) {
  const child = spawn(process.execPath, args, {
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((done, fail) => {
    const tail = [];
    for (const stream of [child.stdout, child.stderr]) {
      let rest = "";
      stream.on("data", (chunk) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop();
        for (const line of lines) {
          onLine?.(line);
          tail.push(line);
          if (tail.length > 20) tail.shift();
          const m = ready.exec(line);
          if (m) done({ child, match: m });
        }
      });
    }
    child.once("error", fail);
    child.once("exit", (code) =>
      fail(new Error(`${args.join(" ")} exited ${code}:\n${tail.join("\n")}`)),
    );
  });
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill("SIGKILL");
  await gone;
}

/** A fake Vexa and a quorum following it; `cap` undefined leaves QUORUM_MAX_MEETINGS unset. */
async function boot(cap) {
  const fake = await start(
    [FAKE],
    {
      FAKE_VEXA_PORT: "0",
      FAKE_VEXA_STEP_MS: "200",
      FAKE_VEXA_LINE_MS: String(LINE_MS),
      FAKE_VEXA_LINE_CHARS: String(LINE_CHARS),
    },
    /fake-vexa on (http:\/\/127\.0\.0\.1:\d+)/,
  );
  const warnings = new Map();
  let quorum;
  try {
    quorum = await start(
      [BUNDLE, "serve"],
      {
        QUORUM_LISTEN: "127.0.0.1:0",
        QUORUM_TOKEN_FILE: join(dir, "token"),
        QUORUM_VEXA_URL: fake.match[1],
        QUORUM_VEXA_API_KEY_FILE: join(dir, "vexa-key"),
        QUORUM_TRANSCRIPT_BUFFER: String(BUFFER),
        // The dev fake has no chat delivery record, so a notice would only log a warn.
        QUORUM_JOIN_NOTICE: "off",
        ...(cap === undefined ? {} : { QUORUM_MAX_MEETINGS: String(cap) }),
      },
      /"msg":"quorum listening","url":"([^"]+)"/,
      (line) => {
        const m = /"level":"(?:warn|error)","msg":"([^"]*)"/.exec(line);
        if (m) warnings.set(m[1], (warnings.get(m[1]) ?? 0) + 1);
      },
    );
  } catch (err) {
    await stop(fake.child);
    throw err;
  }
  return {
    url: quorum.match[1],
    pid: quorum.child.pid,
    warnings,
    async close() {
      await stop(quorum.child);
      await stop(fake.child);
    },
  };
}

const auth = { Authorization: `Bearer ${TOKEN}` };

async function call(url, name, args) {
  const res = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      ...auth,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const envelope = JSON.parse(text).result?.structuredContent;
  if (!envelope) throw new Error(`${name}: ${text.slice(0, 300)}`);
  return { envelope, bytes: Buffer.byteLength(text) };
}

const letters = (n, width) =>
  Array.from({ length: width }, (_, i) =>
    String.fromCharCode(97 + (Math.floor(n / 26 ** i) % 26)),
  ).join("");

const joinMeeting = (url, i) =>
  call(url, "meeting.join", {
    url: `https://meet.google.com/abc-defg-${letters(i, 3)}`,
    display_name: "Load",
  });

/** One /events consumer: counts events, checks every meeting's seq has no gap, times chat lines. */
async function consume(url) {
  const abort = new globalThis.AbortController();
  const res = await fetch(`${url}/events`, { headers: auth, signal: abort.signal });
  if (!res.ok) throw new Error(`/events answered ${res.status}`);
  const seen = {
    seq: new Map(),
    segments: new Map(),
    total: 0,
    gaps: 0,
    lags: undefined,
    ended: false,
    close: () => abort.abort(),
  };
  const read = async () => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of res.body) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const e = JSON.parse(line.slice(6));
        if (e.seq === undefined) continue;
        seen.total += 1;
        if (e.seq !== (seen.seq.get(e.meeting_id) ?? 0) + 1) seen.gaps += 1;
        seen.seq.set(e.meeting_id, e.seq);
        if (e.type === "segment") {
          seen.segments.set(e.meeting_id, (seen.segments.get(e.meeting_id) ?? 0) + 1);
        } else if (e.type === "chat") {
          // The fake stamps a chat line as it sends it: fake -> quorum -> this consumer.
          seen.lags?.push(Date.now() - Date.parse(e.at));
        }
      }
    }
  };
  read()
    .catch(() => undefined)
    .finally(() => (seen.ended = true));
  return seen;
}

function procStat(pid) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const mib = (key) => Number(new RegExp(`${key}:\\s+(\\d+) kB`).exec(status)[1]) / 1024;
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  // Fields after the parenthesised command: utime and stime are the 12th and 13th.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return {
    rss: mib("VmRSS"),
    peak: mib("VmHWM"),
    cpuMs: (Number(fields[11]) + Number(fields[12])) * TICK_MS,
  };
}

async function scrape(url) {
  const text = await fetch(`${url}/metrics`, { headers: auth }).then((r) => r.text());
  return (prefix, ...labels) =>
    text
      .split("\n")
      .filter((l) => l.startsWith(prefix) && labels.every((label) => l.includes(label)))
      .reduce((sum, l) => sum + Number(l.slice(l.lastIndexOf(" ") + 1)), 0);
}

const percentile = (xs, p) => {
  const sorted = [...xs].sort((a, b) => a - b);
  const x = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? NaN;
  return Math.round(x * 10) / 10;
};
const summary = (xs) => ({
  n: xs.length,
  p50: percentile(xs, 0.5),
  p95: percentile(xs, 0.95),
  p99: percentile(xs, 0.99),
  max: percentile(xs, 1),
});

async function defaultCap() {
  const q = await boot(undefined);
  try {
    for (let i = 0; i < CAP_SEARCH_LIMIT; i++) {
      const { envelope } = await joinMeeting(q.url, i);
      if (!envelope.ok) return { accepted: i, code: envelope.error.code };
    }
    return { accepted: CAP_SEARCH_LIMIT, code: "none" };
  } finally {
    await q.close();
  }
}

async function measure(count, cap) {
  const q = await boot(count > cap ? count : undefined);
  let events;
  try {
    const idle = procStat(q.pid).rss;
    events = await consume(q.url);
    const joinStarted = Date.now();
    const joined = await Promise.all(
      Array.from({ length: count }, (_, i) => joinMeeting(q.url, i)),
    );
    const ids = joined.map((j) => j.envelope.meeting_id);
    check(
      joined.every((j) => j.envelope.ok),
      `${count}: a join was refused`,
    );
    await until(
      async () => (await scrape(q.url))("quorum_meetings{", 'state="live"') === count,
      60_000,
      `${count} live meetings`,
    );
    const liveMs = Date.now() - joinStarted;
    await until(
      () => ids.every((id) => (events.segments.get(id) ?? 0) > BUFFER),
      BUFFER * LINE_MS * 3 + 60_000,
      `${count} full transcript buffers`,
    );

    const latency = { status: [], "read new": [], "chat.post": [], "read all": [] };
    const cursor = new Map();
    let fullBytes = 0;
    let toolErrors = 0;
    const timed = async (kind, name, args) => {
      const t = performance.now();
      const r = await call(q.url, name, args);
      latency[kind].push(performance.now() - t);
      if (!r.envelope.ok) toolErrors += 1;
      return r;
    };
    events.lags = [];
    const before = procStat(q.pid);
    const totalBefore = events.total;
    const windowStarted = Date.now();
    let nextFullRead = windowStarted;
    for (let i = 0; Date.now() - windowStarted < WINDOW_MS; i++) {
      const id = ids[i % ids.length];
      await timed("status", "meeting.status", { meeting_id: id });
      const read = await timed("read new", "transcript.read", {
        meeting_id: id,
        after_seq: cursor.get(id) ?? events.seq.get(id),
      });
      cursor.set(id, read.envelope.next_seq);
      await timed("chat.post", "chat.post", { meeting_id: id, text: "load probe" });
      if (Date.now() >= nextFullRead) {
        nextFullRead += FULL_READ_EVERY_MS;
        const full = await timed("read all", "transcript.read", { meeting_id: id });
        fullBytes = full.bytes;
        check(full.envelope.segments.length === BUFFER, `${count}: buffer not full`);
        check(
          // quorum trims the text, so a line padded up to a trailing space is one short.
          full.envelope.segments.every((s) => s.text.length >= LINE_CHARS - 1),
          `${count}: transcript lines shorter than --line-chars`,
        );
      }
      await sleep(TOOL_PAUSE_MS);
    }
    const elapsed = Date.now() - windowStarted;
    const after = procStat(q.pid);
    const lags = events.lags;
    events.lags = undefined;
    const metric = await scrape(q.url);

    const result = {
      meetings: count,
      liveMs,
      eventsPerS: Math.round((events.total - totalBefore) / (elapsed / 1000)),
      rssIdleMiB: Math.round(idle),
      rssMiB: Math.round(after.rss),
      rssPeakMiB: Math.round(after.peak),
      cpuPercent: Math.round(((after.cpuMs - before.cpuMs) / elapsed) * 100),
      fullReadKiB: Math.round(fullBytes / 1024),
      lagMs: summary(lags),
      latencyMs: Object.fromEntries(Object.entries(latency).map(([k, v]) => [k, summary(v)])),
      seqGaps: events.gaps,
      toolErrors,
      upstreamErrors: metric("quorum_upstream_requests_total{", 'outcome="error"'),
      vexaWsEvents: metric("quorum_vexa_ws_events_total{"),
      warnings: Object.fromEntries(q.warnings),
    };
    check(events.gaps === 0, `${count}: ${events.gaps} gaps in the /events seq`);
    check(!events.ended, `${count}: the /events stream ended`);
    check(toolErrors === 0, `${count}: ${toolErrors} tool errors`);
    check(result.upstreamErrors === 0, `${count}: ${result.upstreamErrors} upstream errors`);
    check(result.vexaWsEvents === 0, `${count}: ${result.vexaWsEvents} Vexa websocket events`);
    check(q.warnings.size === 0, `${count}: warnings ${JSON.stringify(result.warnings)}`);
    return result;
  } finally {
    events?.close();
    await q.close();
  }
}

const ms = (s) => `${s.p50.toFixed(0)} / ${s.p95.toFixed(0)} / ${s.max.toFixed(0)}`;

try {
  const cap = await defaultCap();
  check(cap.code === "rate_limited", `no rate_limited within ${CAP_SEARCH_LIMIT} joins`);
  console.log(
    `load: node ${process.version}, ${availableParallelism()} CPUs, default cap accepts ` +
      `${cap.accepted} meetings, then ${cap.code}`,
  );
  const results = [];
  for (const count of LEVELS) {
    const r = await measure(count, cap.accepted);
    results.push(r);
    console.log(`load: ${JSON.stringify(r)}`);
  }
  console.log(
    "\n| meetings | events/s | RSS peak MiB | CPU % of a core | SSE lag ms (p50/p95/max) " +
      "| status ms | read new ms | chat.post ms | read all ms |\n" +
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const r of results) {
    console.log(
      `| ${r.meetings} | ${r.eventsPerS} | ${r.rssPeakMiB} | ${r.cpuPercent} | ${ms(r.lagMs)} ` +
        `| ${ms(r.latencyMs.status)} | ${ms(r.latencyMs["read new"])} ` +
        `| ${ms(r.latencyMs["chat.post"])} | ${ms(r.latencyMs["read all"])} |`,
    );
  }
} catch (err) {
  failures.push(err.stack ?? String(err));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
for (const f of failures) console.error(`load: FAIL ${f}`);
if (!failures.length) console.log("load: PASS");
process.exit(failures.length ? 1 : 0);
