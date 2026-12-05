import assert from "node:assert/strict";
import test from "node:test";
import { speechUrl, synthesize, TtsError } from "../src/tts.js";

/** A fetch stand-in; no test touches the network. */
function fakeFetch(response) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    if (response instanceof Error) throw response;
    return response;
  };
  return { impl, calls };
}

function bytes(text) {
  return new TextEncoder().encode(text).buffer;
}

function ok(body) {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
  };
}

test("appends /v1/audio/speech once", () => {
  assert.equal(speechUrl("https://tts.example"), "https://tts.example/v1/audio/speech");
  assert.equal(speechUrl("https://tts.example/"), "https://tts.example/v1/audio/speech");
  assert.equal(
    speechUrl("https://tts.example/v1/audio/speech"),
    "https://tts.example/v1/audio/speech",
  );
});

test("posts the OpenAI-compatible body and sends X-API-Key when a token exists", async () => {
  const pcm = Buffer.from([1, 2, 3, 4]);
  const { impl, calls } = fakeFetch(ok(pcm));
  const result = await synthesize({
    baseUrl: "https://tts.example",
    token: "secret",
    text: "hello",
    voice: "af_heart",
    fetchImpl: impl,
  });
  assert.deepEqual(result, pcm);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://tts.example/v1/audio/speech");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["X-API-Key"], "secret");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    model: "tts-1",
    input: "hello",
    voice: "af_heart",
    response_format: "pcm",
  });
});

test("sends speed only when it is a real variation", async () => {
  const { impl, calls } = fakeFetch(ok(Buffer.from([1, 2])));
  await synthesize({
    baseUrl: "https://tts.example",
    text: "hi",
    voice: "af_heart",
    speed: 0.94,
    fetchImpl: impl,
  });
  assert.equal(JSON.parse(calls[0].init.body).speed, 0.94);

  const plain = fakeFetch(ok(Buffer.from([1, 2])));
  await synthesize({
    baseUrl: "https://tts.example",
    text: "hi",
    voice: "af_heart",
    speed: 1,
    fetchImpl: plain.impl,
  });
  assert.equal("speed" in JSON.parse(plain.calls[0].init.body), false);
});

test("omits X-API-Key when no token is configured", async () => {
  const { impl, calls } = fakeFetch(ok(Buffer.from([0, 0])));
  await synthesize({
    baseUrl: "https://tts.example",
    text: "hi",
    voice: "af_heart",
    fetchImpl: impl,
  });
  assert.equal("X-API-Key" in calls[0].init.headers, false);
});

test("surfaces a non-2xx answer without leaking the token", async () => {
  const response = {
    ok: false,
    status: 401,
    arrayBuffer: async () => bytes("bad key"),
  };
  const { impl } = fakeFetch(response);
  await assert.rejects(
    synthesize({
      baseUrl: "https://tts.example",
      token: "super-secret-token",
      text: "hi",
      voice: "af_heart",
      fetchImpl: impl,
    }),
    (err) => {
      assert.ok(err instanceof TtsError);
      assert.match(err.message, /answered 401/);
      assert.doesNotMatch(err.message, /super-secret-token/);
      return true;
    },
  );
});

test("rejects empty audio", async () => {
  const { impl } = fakeFetch(ok(Buffer.alloc(0)));
  await assert.rejects(
    synthesize({ baseUrl: "https://tts.example", text: "hi", voice: "v", fetchImpl: impl }),
    /no audio/,
  );
});

test("wraps an unreachable service", async () => {
  const { impl } = fakeFetch(new Error("ECONNREFUSED"));
  await assert.rejects(
    synthesize({ baseUrl: "https://tts.example", text: "hi", voice: "v", fetchImpl: impl }),
    /unreachable or timed out/,
  );
});
