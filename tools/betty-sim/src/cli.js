import { ConfigError, loadConfig, readEnvFile } from "./config.js";
import { groupSpeakers, describeSpeakers, runScenario } from "./bot.js";
import { exitCodeFor } from "./expect.js";
import { createLogger } from "./log.js";
import { ScenarioError, readScenarioFile } from "./scenario.js";

const USAGE = `betty-sim - scripted Discord participant simulator for Betty end-to-end tests

Usage:
  betty-sim --env <env-file> --scenario <scenario.json> [--dry-run] [--confirm] [--debug]

  --env        path to the KEY=VALUE env file (DISCORD_TOKEN, GUILD_ID, ...)
  --scenario   path to the ordered scenario JSON file
  --dry-run    validate config and scenario, print the plan, connect to nothing
  --confirm    required to actually join and speak/post
  --debug      also log debug lines

Without --confirm the tool refuses to run; --dry-run needs no confirmation.`;

export function parseArgs(argv) {
  const opts = { dryRun: false, confirm: false, debug: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--env":
        opts.envPath = argv[++i];
        break;
      case "--scenario":
        opts.scenarioPath = argv[++i];
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--confirm":
        opts.confirm = true;
        break;
      case "--debug":
        opts.debug = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        throw new ConfigError(`unknown argument "${arg}"`);
    }
  }
  if (opts.help) return opts;
  if (!opts.envPath) throw new ConfigError("--env <env-file> is required");
  if (!opts.scenarioPath) throw new ConfigError("--scenario <scenario.json> is required");
  return opts;
}

/** Prints the validated plan. Token values never reach this output; only env key names. */
export function formatPlan({ config, scenario, env }) {
  const lines = [];
  lines.push(`scenario: ${scenario.name} (${scenario.steps.length} steps)`);
  if (scenario.description) lines.push(`description: ${scenario.description}`);
  lines.push(`guild: ${config.guildId}`);
  lines.push(`voice channel: ${config.voiceChannelId}`);
  lines.push(`text channel: ${config.textChannelId}`);
  lines.push(
    config.ttsEnabled
      ? `tts: enabled (${config.ttsUrl})`
      : `tts: disabled (TTS_TOKEN unset; voice steps will be posted to chat)`,
  );
  lines.push(`voice replies count as answers: ${config.replyVoice ?? "bot"}`);
  lines.push("speakers:");
  for (const speaker of describeSpeakers(env, scenario)) {
    lines.push(`  ${speaker.name} (nick ${speaker.nickname}) via ${speaker.tokenSource}`);
  }
  if (scenario.strict) lines.push("strict: yes (a failed expectation exits nonzero)");
  if (scenario.noiseSnrDb !== undefined) {
    lines.push(`noise bed: white noise at ${scenario.noiseSnrDb} dB SNR on every voice line`);
  }
  lines.push("steps:");
  scenario.steps.forEach((step, i) => {
    const flags = [];
    if (step.delayMs > 0) flags.push(`delay ${step.delayMs} ms`);
    if (step.overlap) flags.push("overlap");
    if (step.interruptMs > 0) flags.push(`interrupt ${step.interruptMs} ms`);
    if (step.waitForReplyMs > 0) flags.push(`wait_for_reply ${step.waitForReplyMs} ms`);
    if (step.mumble) flags.push("mumble");
    if (step.filler) flags.push("filler");
    if (step.expectation) {
      flags.push(`expect ${step.expectation.reply} within ${step.expectation.byS} s`);
    }
    const tail = flags.length > 0 ? ` (${flags.join(", ")})` : "";
    lines.push(`  ${i + 1}. ${step.speaker} ${step.mode}${tail}: ${step.text}`);
  });
  return lines.join("\n");
}

/**
 * Entry point. Returns a process exit code; never calls process.exit, so a caller (or a test)
 * keeps control.
 */
export async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`betty-sim: ${err.message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const log = createLogger({ debug: opts.debug });
  let config;
  let scenario;
  let env;
  try {
    env = readEnvFile(opts.envPath);
    config = loadConfig(env);
    scenario = readScenarioFile(opts.scenarioPath);
    groupSpeakers(env, scenario);
  } catch (err) {
    if (err instanceof ConfigError || err instanceof ScenarioError) {
      console.error(`betty-sim: ${err.message}`);
      return 1;
    }
    throw err;
  }

  if (opts.dryRun) {
    console.log("dry run: validated config and scenario; no connection made");
    console.log(formatPlan({ config, scenario, env }));
    return 0;
  }

  if (!opts.confirm) {
    console.error(
      "betty-sim: refusing to join without --confirm. " +
        "Run with --dry-run to validate the plan first.",
    );
    return 2;
  }

  const controller = new AbortController();
  const onSignal = (name) => {
    log.warn(`${name} received; leaving the channel`);
    controller.abort();
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  try {
    log.info(`running ${scenario.name}: ${scenario.steps.length} steps`);
    const summary = await runScenario({ config, scenario, env, log, signal: controller.signal });
    return exitCodeFor({ strict: scenario.strict, summary });
  } catch (err) {
    log.error(`scenario failed: ${err?.message ?? err}`);
    return 1;
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }
}
