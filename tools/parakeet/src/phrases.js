// The spoken lines of the synthetic fixture. Each names the hotwords it contains (RFC
// scorecard: "Betty", "betty leave", "hive queue", repository names) and whether it addresses
// Betty. Written as a meeting would say them; numbers are spelled out so scoring does not
// depend on how an engine writes digits.
export const PHRASES = [
  {
    text: "Betty, what is on the hive queue this morning?",
    hotwords: ["Betty", "hive queue"],
    addressed: true,
  },
  { text: "Betty leave.", hotwords: ["Betty", "betty leave"], addressed: true },
  { text: "Okay Betty, please leave the call now.", hotwords: ["Betty"], addressed: true },
  {
    text: "Can someone open a pull request against quorum companion for the settings page?",
    hotwords: ["pull request", "quorum companion"],
    addressed: false,
  },
  {
    text: "Betty, how many issues are open on homebrew hive?",
    hotwords: ["Betty", "homebrew hive"],
    addressed: true,
  },
  {
    text: "The hive queue was empty until the scanner woke up again.",
    hotwords: ["hive queue"],
    addressed: false,
  },
  {
    text: "I think rationguard is throttling the agents a bit too hard.",
    hotwords: ["rationguard"],
    addressed: false,
  },
  {
    text: "Betty, summarise the last three pull requests on quorum.",
    hotwords: ["Betty", "pull requests", "quorum"],
    addressed: true,
  },
  {
    text: "We moved the transcription service onto the Kubernetes cluster last week.",
    hotwords: ["Kubernetes"],
    addressed: false,
  },
  {
    text: "Hey Betty, can you file an issue about the Spektacular spec?",
    hotwords: ["Betty", "Spektacular"],
    addressed: true,
  },
  {
    text: "The vexa bot joined the Teams call but nobody admitted it.",
    hotwords: ["vexa"],
    addressed: false,
  },
  {
    text: "Betty, who has dibs on the crux refactor?",
    hotwords: ["Betty", "dibs", "crux"],
    addressed: true,
  },
  {
    text: "Let's talk about board pressure before the KubeCon deadline.",
    hotwords: ["board pressure", "KubeCon"],
    addressed: false,
  },
  {
    text: "Betty, add promptargs and pluk to the release notes.",
    hotwords: ["Betty", "promptargs", "pluk"],
    addressed: true,
  },
  {
    text: "Hotshot finished the review an hour ago, so it can merge after lunch.",
    hotwords: ["hotshot"],
    addressed: false,
  },
  {
    text: "Betty, is the hive queue still growing or did it level off?",
    hotwords: ["Betty", "hive queue"],
    addressed: true,
  },
  {
    text: "My microphone keeps cutting out when the fan spins up.",
    hotwords: [],
    addressed: false,
  },
  {
    text: "Thanks everyone, Betty leave, we are done for today.",
    hotwords: ["Betty", "betty leave"],
    addressed: true,
  },
  {
    text: "The CNCF sandbox review wants a clearer governance document.",
    hotwords: ["CNCF"],
    addressed: false,
  },
  {
    text: "Betty, read me the inbox from the hub and the spoke.",
    hotwords: ["Betty", "inbox", "hub", "spoke"],
    addressed: true,
  },
];

/** Kokoro v0.19 speaker ids used, in rotation: af_bella, am_adam, bf_emma, bm_george. */
export const VOICES = [
  { sid: 1, name: "af_bella" },
  { sid: 5, name: "am_adam" },
  { sid: 7, name: "bf_emma" },
  { sid: 9, name: "bm_george" },
];
