// The two transcription engines under test, both through sherpa-onnx (Apache-2.0) so the
// comparison runs on one runtime: Parakeet TDT 0.6B v3 int8 (the candidate) and Whisper
// base.en (the realtime tier's model today).
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const sherpa = require("sherpa-onnx-node");

export const SAMPLE_RATE = 16000;

export const ENGINES = {
  parakeet: {
    label: "Parakeet TDT 0.6B v3 (int8)",
    dir: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
    modelConfig: (d, threads) => ({
      transducer: {
        encoder: join(d, "encoder.int8.onnx"),
        decoder: join(d, "decoder.int8.onnx"),
        joiner: join(d, "joiner.int8.onnx"),
      },
      tokens: join(d, "tokens.txt"),
      modelType: "nemo_transducer",
      numThreads: threads,
      provider: "cpu",
      debug: 0,
    }),
  },
  "whisper-base.en": {
    label: "Whisper base.en (fp32)",
    dir: "sherpa-onnx-whisper-base.en",
    modelConfig: (d, threads) => ({
      whisper: {
        encoder: join(d, "base.en-encoder.onnx"),
        decoder: join(d, "base.en-decoder.onnx"),
        language: "en",
        task: "transcribe",
      },
      tokens: join(d, "base.en-tokens.txt"),
      numThreads: threads,
      provider: "cpu",
      debug: 0,
    }),
  },
};

/**
 * Load an engine. Returns {recognizer, loadMs, transcribe(samples, sampleRate) -> text}.
 * `samples` is a Float32Array in [-1, 1].
 */
export function loadEngine(name, modelsDir, threads = 2) {
  const spec = ENGINES[name];
  if (!spec) {
    throw new Error(`unknown engine ${name}; want one of ${Object.keys(ENGINES).join(", ")}`);
  }
  const t0 = performance.now();
  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: spec.modelConfig(join(modelsDir, spec.dir), threads),
    decodingMethod: "greedy_search",
  });
  const loadMs = performance.now() - t0;
  return {
    name,
    label: spec.label,
    loadMs,
    transcribe(samples, sampleRate = SAMPLE_RATE) {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate });
      recognizer.decode(stream);
      return recognizer.getResult(stream).text.trim();
    },
    /** As transcribe, off the event loop (sherpa-onnx runs the decode on a worker thread). */
    async transcribeAsync(samples, sampleRate = SAMPLE_RATE) {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate });
      const result = await recognizer.decodeAsync(stream);
      return result.text.trim();
    },
  };
}

export function readWave(path) {
  return sherpa.readWave(path, false);
}

export function writeWave(path, samples, sampleRate = SAMPLE_RATE) {
  return sherpa.writeWave(path, { samples, sampleRate });
}

export { sherpa };
