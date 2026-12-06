import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { groupSpeakers } from "../src/bot.js";
import { ConfigError } from "../src/config.js";
import { formatPlan, main, parseArgs } from "../src/cli.js";
import { parseScenario } from "../src/scenario.js";

const FAKE_TOKEN = "FAKE.TOKEN.DO_NOT_USE";

const ENV_TEXT = [
  "GUILD_ID=111111111111111111",
  "VOICE_CHANNEL_ID=222222222222222222",
  "TEXT_CHANNEL_ID=333333333333333333",
  `DISCORD_TOKEN=${FAKE_TOKEN}`,
  "TTS_TOKEN=fake-tts-key",
].join("\n");

const SCENARIO = {
  name: "cli-test",
  speakers: [{ name: "Alice" }, { name: "Bob" }],
  steps: [
    { speaker: "Alice", mode: "chat", text: "hello" },
    { speaker: "Bob", mode: "voice", text: "hi", wait_for_reply_ms: 1000 },
  ],
};

function tempFiles() {
  const dir = mkdtempSync(join(tmpdir(), "betty-sim-"));
  const envPath = join(dir, "betty.env");
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(envPath, ENV_TEXT);
  writeFileSync(scenarioPath, JSON.stringify(SCENARIO));
  return { envPath, scenarioPath };
}

function capture(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  return Promise.resolve(fn())
    .then((code) => ({ code, output: lines.join("\n") }))
    .finally(() => {
      console.log = original;
    });
}

test("parses flags and requires both paths", () => {
  const opts = parseArgs(["--env", "a.env", "--scenario", "s.json", "--dry-run", "--confirm"]);
  assert.equal(opts.envPath, "a.env");
  assert.equal(opts.scenarioPath, "s.json");
  assert.equal(opts.dryRun, true);
  assert.equal(opts.confirm, true);
  assert.throws(() => parseArgs(["--scenario", "s.json"]), /--env/);
  assert.throws(() => parseArgs(["--env", "a.env"]), /--scenario/);
  assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
});

test("groups speakers by token and reports missing tokens", () => {
  const scenario = parseScenario(SCENARIO);
  const shared = groupSpeakers({ DISCORD_TOKEN: "shared" }, scenario);
  assert.equal(shared.length, 1);
  assert.deepEqual(shared[0].speakers, ["Alice", "Bob"]);

  const split = groupSpeakers({ DISCORD_TOKEN_ALICE: "a", DISCORD_TOKEN_BOB: "b" }, scenario);
  assert.equal(split.length, 2);
  assert.throws(() => groupSpeakers({}, scenario), ConfigError);
});

test("the plan names token sources but never token values", () => {
  const scenario = parseScenario(SCENARIO);
  const plan = formatPlan({
    config: {
      guildId: "1",
      voiceChannelId: "2",
      textChannelId: "3",
      ttsEnabled: true,
      ttsUrl: "u",
    },
    scenario,
    env: { DISCORD_TOKEN: FAKE_TOKEN, TTS_TOKEN: "fake-tts-key" },
  });
  assert.match(plan, /DISCORD_TOKEN/);
  assert.match(plan, /2 steps/);
  assert.doesNotMatch(plan, /FAKE\.TOKEN/);
  assert.doesNotMatch(plan, /fake-tts-key/);
});

test("the plan names the noise bed only when the scenario sets one", () => {
  const config = { guildId: "1", voiceChannelId: "2", textChannelId: "3", ttsEnabled: false };
  const env = { DISCORD_TOKEN: FAKE_TOKEN };
  const quiet = formatPlan({ config, scenario: parseScenario(SCENARIO), env });
  assert.doesNotMatch(quiet, /noise bed/);
  const noisy = formatPlan({
    config,
    scenario: parseScenario({ ...SCENARIO, noise_snr_db: 8 }),
    env,
  });
  assert.match(noisy, /noise bed: white noise at 8 dB SNR/);
});

test("--dry-run validates and prints the plan without connecting", async () => {
  const { envPath, scenarioPath } = tempFiles();
  const { code, output } = await capture(() =>
    main(["--env", envPath, "--scenario", scenarioPath, "--dry-run"]),
  );
  assert.equal(code, 0);
  assert.match(output, /dry run/);
  assert.match(output, /1\. Alice chat/);
  assert.doesNotMatch(output, /FAKE\.TOKEN/);
});

test("refuses to run without --confirm", async () => {
  const { envPath, scenarioPath } = tempFiles();
  const { code } = await capture(() => main(["--env", envPath, "--scenario", scenarioPath]));
  assert.equal(code, 2);
});

test("a missing required key fails validation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "betty-sim-"));
  const envPath = join(dir, "bad.env");
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(envPath, "GUILD_ID=111111111111111111\n");
  writeFileSync(scenarioPath, JSON.stringify(SCENARIO));
  const { code } = await capture(() => main(["--env", envPath, "--scenario", scenarioPath]));
  assert.equal(code, 1);
});
