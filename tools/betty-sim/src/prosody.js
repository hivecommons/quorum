/**
 * Optional human disfluencies for a scripted line.
 *
 * `filler: true` inserts one filler word ("uh", "so", "I mean", ...) at a natural seam.
 * `mumble: true` applies a deterministic disfluency (a leading hesitation or a repeated word) and
 * asks the TTS gateway for a slightly faster or slower rate. Everything is seeded from the line
 * text plus its index, so a rerun produces the same audio, which keeps the live batteries
 * reproducible.
 */

const FILLERS = ["uh", "so", "I mean", "um", "well", "you know"];
/** Kokoro/OpenAI-compatible speed values: only slightly off 1.0, so speech stays intelligible. */
const SLOW = 0.94;
const FAST = 1.06;

/** FNV-1a: small, stable and good enough to pick a disfluency. */
export function hashText(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function pick(list, seed) {
  return list[seed % list.length];
}

/** Inserts a filler before the first clause break, or at the start when there is none. */
export function insertFiller(text, seed) {
  const filler = pick(FILLERS, seed);
  const comma = text.indexOf(",");
  if (comma > 0 && comma < text.length - 1) {
    const head = text.slice(0, comma + 1);
    const tail = text.slice(comma + 1).trimStart();
    return `${head} ${filler}, ${tail}`;
  }
  return `${filler}, ${text}`;
}

/** Repeats the first word, the way people stumble when they start a sentence too fast. */
export function repeatFirstWord(text) {
  const match = /^([A-Za-z']+)(\s+)(.+)$/.exec(text);
  if (!match) return text;
  return `${match[1]} ${match[1]} ${match[3]}`;
}

/**
 * Returns the text to synthesize and an optional TTS speed for a step.
 * Plain steps pass through untouched with no speed, preserving the old request shape.
 */
export function prosodyFor(step, index = 0) {
  const seed = hashText(`${index}:${step.text}`);
  let text = step.text;
  let speed;
  if (step.filler) text = insertFiller(text, seed);
  if (step.mumble) {
    // Three alternative disfluencies, so consecutive mumbled lines do not look identical.
    const variant = seed % 3;
    if (variant === 0 && !step.filler) text = insertFiller(text, seed + 1);
    else if (variant === 1) text = repeatFirstWord(text);
    else text = `Uh, ${text}`;
    speed = seed % 2 === 0 ? SLOW : FAST;
  }
  return { text, speed };
}
