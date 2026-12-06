import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createReplyTracker } from "../src/bot.js";

/**
 * Regression tests for hivecommons/hive#21629: the simulator's expectations used a shared queue
 * that handed each reply to the oldest open window, so with more than one window open a later
 * step's answer could be scored against an earlier line and the line that asked fail.
 *
 * Discord's reply reference (`message.reference.messageId`) is the correlation the platform
 * already carries; it names the simulator's chat line for the step that asked. An uncorrelated
 * reply - a voice utterance, or a chat line posted without a reference - goes to the step that
 * just asked (the most recently opened window).
 */

const TEXT_CHANNEL = "333333333333333333";
const silent = { info() {}, warn() {}, error() {}, debug() {} };

/**
 * The reply windows' own timers are unref'd so a live run can exit promptly; a test that awaits
 * one needs a referenced handle to keep the Node test runner's event loop alive.
 */
function keepAlive(t) {
  const timer = setInterval(() => {}, 1000);
  t.after(() => clearInterval(timer));
}

function makeTracker() {
  const client = new EventEmitter();
  const tracker = createReplyTracker({
    participants: [{ client }],
    textChannelId: TEXT_CHANNEL,
    ourIds: new Set(["sim-bot"]),
    log: silent,
  });
  return { client, tracker };
}

function reply(client, { content = "ok", reference } = {}) {
  client.emit("messageCreate", {
    channelId: TEXT_CHANNEL,
    author: { id: "betty", username: "Betty" },
    content,
    reference: reference ? { messageId: reference } : undefined,
  });
}

test("out-of-order replies land on the step each one references", async (t) => {
  keepAlive(t);
  const { client, tracker } = makeTracker();
  // Two `eventual` windows open at once, the shape of the incident-triage battery.
  const build = tracker.open({ reply: "eventual", byS: 5 }, { index: 0, text: "latest build?" });
  const recap = tracker.open({ reply: "eventual", byS: 5 }, { index: 1, text: "recap?" });
  build.attachMessageId("msg-build");
  recap.attachMessageId("msg-recap");

  // The recap answer comes back first; the build answer follows.
  reply(client, { content: "the timeline was: 502s, rollback", reference: "msg-recap" });
  reply(client, { content: "main built green at 14:02", reference: "msg-build" });

  const [buildOutcome, recapOutcome] = await Promise.all([build, recap]);
  assert.equal(buildOutcome.replied, true);
  assert.equal(recapOutcome.replied, true);
  assert.equal(buildOutcome.content, "main built green at 14:02");
  assert.equal(recapOutcome.content, "the timeline was: 502s, rollback");
  assert.equal(buildOutcome.correlated, true);
  assert.equal(buildOutcome.step, 0);
  assert.equal(recapOutcome.step, 1);
  tracker.close();
});

test("an uncorrelated reply goes to the step that just asked, not the oldest window", async (t) => {
  keepAlive(t);
  const { client, tracker } = makeTracker();
  const older = tracker.open({ reply: "eventual", byS: 0.2 }, { index: 0 });
  const newest = tracker.open({ reply: "eventual", byS: 0.2 }, { index: 1 });

  // A voice ack carries no reference; it answers the line that was just spoken.
  reply(client, { content: "on it" });

  const [olderOutcome, newestOutcome] = await Promise.all([older, newest]);
  assert.equal(newestOutcome.replied, true);
  assert.equal(newestOutcome.content, "on it");
  assert.equal(newestOutcome.step, 1);
  assert.equal(olderOutcome.replied, false, "a stale window must not take the newer step's reply");
  tracker.close();
});

test("in-order replies pass every step", async (t) => {
  keepAlive(t);
  const { client, tracker } = makeTracker();
  const first = tracker.open({ reply: "yes", byS: 1 }, { index: 0 });
  reply(client, { content: "here is the build status" });
  const firstOutcome = await first;

  const second = tracker.open({ reply: "yes", byS: 1 }, { index: 1 });
  reply(client, { content: "here is the recap" });
  const secondOutcome = await second;

  assert.equal(firstOutcome.replied, true);
  assert.equal(firstOutcome.content, "here is the build status");
  assert.equal(secondOutcome.replied, true);
  assert.equal(secondOutcome.content, "here is the recap");
  tracker.close();
});

test("a reply referencing a settled step's line does not settle a later step", async (t) => {
  keepAlive(t);
  const { client, tracker } = makeTracker();
  const first = tracker.open({ reply: "yes", byS: 1 }, { index: 0 });
  first.attachMessageId("msg-first");
  reply(client, { content: "answered", reference: "msg-first" });
  await first;

  const later = tracker.open({ reply: "eventual", byS: 0.2 }, { index: 1 });
  later.attachMessageId("msg-later");
  // A duplicate of the earlier reply must not be scored as the later step's answer.
  reply(client, { content: "answered", reference: "msg-first" });

  const laterOutcome = await later;
  assert.equal(laterOutcome.replied, false);
  tracker.close();
});

test("a silence window still passes when a later step expects the reply", async (t) => {
  keepAlive(t);
  const { client, tracker } = makeTracker();
  const expects = tracker.open({ reply: "eventual", byS: 0.2 }, { index: 0 });
  const silence = tracker.open({ reply: "no", byS: 0.2 }, { index: 1 });

  reply(client, { content: "still the previous question's answer" });

  const [expectsOutcome, silenceOutcome] = await Promise.all([expects, silence]);
  assert.equal(expectsOutcome.replied, true);
  assert.equal(expectsOutcome.step, 0);
  assert.equal(silenceOutcome.replied, false);
  tracker.close();
});
