import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  apiKeyMatches,
  assertBindAuthenticated,
  createTranscriptionServer,
} from "../src/service.js";
import { encodeWav } from "../src/wav.js";

let server;
let base;
let release;
const calls = [];

before(async () => {
  server = createTranscriptionServer({
    model: "fake",
    token: "secret",
    transcribe: async (samples, rate) => {
      calls.push({ n: samples.length, rate });
      if (samples.length === 3) {
        await new Promise((r) => (release = r));
      }
      return `heard ${samples.length} at ${rate}`;
    },
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

function form(samples, rate = 16000) {
  const f = new FormData();
  f.append("file", new Blob([encodeWav(Float32Array.from(samples), rate)]), "audio.wav");
  f.append("model", "whisper-1");
  f.append("prompt", "Betty");
  f.append("hotwords", "Betty");
  return f;
}

const post = (body, key = "secret") =>
  fetch(`${base}/v1/audio/transcriptions`, { method: "POST", body, headers: { "X-API-Key": key } });

test("answers the quorum request shape with text", async () => {
  const res = await post(form([0, 0.1, 0.2, 0.3], 16000));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { text: "heard 4 at 16000" });
});

test("requires the API key when a token is set", async () => {
  const res = await post(form([0]), "wrong");
  assert.equal(res.status, 401);
});

test("rejects a body that is not a WAV", async () => {
  const f = new FormData();
  f.append("file", new Blob([Buffer.from("not audio at all")]), "audio.wav");
  const res = await post(f);
  assert.equal(res.status, 400);
});

test("rejects a missing file", async () => {
  const f = new FormData();
  f.append("model", "whisper-1");
  assert.equal((await post(f)).status, 400);
});

test("sheds load with 503 and Retry-After while busy", async () => {
  const first = post(form([0, 0, 0]));
  while (!release) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const busy = await post(form([0]));
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get("retry-after"), "1");
  release();
  assert.equal((await first).status, 200);
});

test("healthz reports the model", async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal((await res.json()).model, "fake");
});

test("rejects a request with no X-API-Key header at all", async () => {
  const res = await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", body: form([0]) });
  assert.equal(res.status, 401);
});

test("apiKeyMatches accepts the token and nothing else", () => {
  assert.ok(apiKeyMatches("secret", "secret"));
  assert.ok(apiKeyMatches(["secret"], "secret"));
  assert.ok(!apiKeyMatches("wrong", "secret"));
  assert.ok(!apiKeyMatches("secretx", "secret"));
  assert.ok(!apiKeyMatches("", "secret"));
  assert.ok(!apiKeyMatches(undefined, "secret"));
  assert.ok(!apiKeyMatches([], "secret"));
});

test("assertBindAuthenticated allows loopback without a token and any host with one", () => {
  assert.doesNotThrow(() => assertBindAuthenticated("127.0.0.1", undefined));
  assert.doesNotThrow(() => assertBindAuthenticated("::1", undefined));
  assert.doesNotThrow(() => assertBindAuthenticated("localhost", undefined));
  assert.doesNotThrow(() => assertBindAuthenticated("0.0.0.0", "secret"));
});

test("assertBindAuthenticated refuses an unauthenticated bind beyond loopback", () => {
  assert.throws(() => assertBindAuthenticated("0.0.0.0", undefined), /refusing to bind/);
  assert.throws(() => assertBindAuthenticated("192.168.1.5", undefined), /refusing to bind/);
  assert.throws(() => assertBindAuthenticated("::", undefined), /refusing to bind/);
});
