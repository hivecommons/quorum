//! Q2 placement cost bench: quorum-companion's in-process `ort` smart-turn (spike C,
//! hivecommons/hive#21411).
//!
//! This builds the companion's own front end and inference code: `smart_turn.rs` and
//! `ort_runtime.rs` are included by path from a checkout of hivecommons/quorum-companion
//! placed next to this repository as `companion/` (the workflow pins the commit; see
//! README.md in this directory). The numbers are therefore the companion placement's real
//! code, not a reimplementation: `ort` `=2.0.0-rc.15` with `load-dynamic`, loading the same
//! ONNX Runtime library the companion bundles, with the same one-thread session options.
//!
//! Measures, on the synthetic cost fixture from gen_synth.py: startup (ONNX Runtime load
//! plus model load), per-call wall time split into the Whisper front end and the int8
//! inference, CPU per call, and the process's peak resident set.
//!
//! Usage: smart-turn-cost-bench --runtime PATH --model PATH --fixture DIR
//!        [--warmup N] [--calls N] [--json OUT]

// The companion's module, verbatim. The paths are relative to this file, so both checkouts
// must sit next to each other (quorum at the root, quorum-companion in `companion/`).
#[path = "../../../../../companion/src-tauri/src/smart_turn.rs"]
mod smart_turn;
#[path = "../../../../../companion/src-tauri/src/ort_runtime.rs"]
mod ort_runtime;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use smart_turn::{LogMel, ModelPaths, SmartTurn};

/// Linux `USER_HZ`: /proc times are counted in these units (100 on every mainstream Linux).
const CLK_TCK: f64 = 100.0;
/// The pause quorum would wait before deciding, appended to each phrase, as score.py probes.
const PAUSE_SAMPLES: usize = 1_600;
const DEFAULT_WARMUP: usize = 10;
const DEFAULT_CALLS: usize = 30;

fn arg(name: &str) -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == name {
            return args.next();
        }
    }
    None
}

fn arg_or(name: &str, default: &str) -> String {
    arg(name).unwrap_or_else(|| default.to_string())
}

/// The fixture as (`name`, 16 kHz mono float samples): each phrase plus the trailing pause.
fn load_phrases(dir: &Path) -> Vec<(String, Vec<f32>)> {
    let mut paths: Vec<PathBuf> = fs::read_dir(dir)
        .unwrap_or_else(|error| panic!("reading {}: {error}", dir.display()))
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .map(|name| name.starts_with("phrase-") && name.ends_with(".raw"))
                .unwrap_or(false)
        })
        .collect();
    paths.sort();
    assert!(!paths.is_empty(), "no phrase-*.raw in {}", dir.display());
    paths
        .into_iter()
        .map(|path| {
            let bytes = fs::read(&path)
                .unwrap_or_else(|error| panic!("reading {}: {error}", path.display()));
            let mut samples: Vec<f32> = bytes
                .chunks_exact(2)
                .map(|chunk| i16::from_le_bytes([chunk[0], chunk[1]]) as f32 / 32768.0)
                .collect();
            samples.resize(samples.len() + PAUSE_SAMPLES, 0.0);
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("phrase")
                .to_string();
            (name, samples)
        })
        .collect()
}

/// This process's user+system CPU time, from /proc/self/stat.
fn cpu_seconds() -> f64 {
    let stat = fs::read_to_string("/proc/self/stat").expect("reading /proc/self/stat");
    // The comm field can contain spaces and parens; everything after the last ')' restarts
    // at field 3 (state), so utime (field 14) and stime (field 15) are indexes 11 and 12.
    let fields = stat[stat.rfind(')').expect("stat comm field") + 1..]
        .split_whitespace()
        .collect::<Vec<_>>();
    (fields[11].parse::<f64>().expect("utime") + fields[12].parse::<f64>().expect("stime"))
        / CLK_TCK
}

/// This process's peak resident set from /proc/self/status, in kB.
fn peak_rss_kb() -> Option<f64> {
    let status = fs::read_to_string("/proc/self/status").ok()?;
    status
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|value| value.parse().ok())
}

fn percentile(values: &[f64], fraction: f64) -> f64 {
    let mut ordered = values.to_vec();
    ordered.sort_by(|a, b| a.partial_cmp(b).expect("NaN in timings"));
    let index = ((ordered.len() - 1) as f64 * fraction).round() as usize;
    ordered[index.min(ordered.len() - 1)]
}

fn main() {
    let runtime = arg("--runtime")
        .expect("--runtime PATH (the ONNX Runtime library the companion bundles)");
    let model = arg("--model").expect("--model PATH");
    let fixture = arg("--fixture").expect("--fixture DIR");
    let warmup: usize = arg_or("--warmup", &DEFAULT_WARMUP.to_string())
        .parse()
        .expect("--warmup N");
    let calls: usize = arg_or("--calls", &DEFAULT_CALLS.to_string())
        .parse()
        .expect("--calls N");
    let json_out = arg("--json");

    let phrases = load_phrases(Path::new(&fixture));
    let paths = ModelPaths {
        runtime: PathBuf::from(&runtime),
        model: PathBuf::from(&model),
    };

    let started = Instant::now();
    let mut detector = SmartTurn::load(&paths)
        .unwrap_or_else(|error| panic!("loading the companion smart-turn: {error}"));
    let startup_ms = started.elapsed().as_secs_f64() * 1000.0;

    let mel = LogMel::new();
    for _ in 0..warmup {
        detector
            .probability(&phrases[0].1)
            .expect("warmup inference");
    }

    let cpu_before = cpu_seconds();
    let mut front_end_ms: Vec<f64> = Vec::new();
    let mut inference_ms: Vec<f64> = Vec::new();
    let mut sanity_probability: Option<f32> = None;
    for (_, phrase) in &phrases {
        for _ in 0..calls {
            let started = Instant::now();
            let features = mel.features(phrase);
            front_end_ms.push(started.elapsed().as_secs_f64() * 1000.0);
            let started = Instant::now();
            let probability = detector
                .probability_of_features(features)
                .expect("inference");
            inference_ms.push(started.elapsed().as_secs_f64() * 1000.0);
            if sanity_probability.is_none() {
                sanity_probability = Some(probability);
            }
        }
    }
    let cpu_after = cpu_seconds();
    let total_calls = (calls * phrases.len()) as f64;
    let cpu_ms_per_call = (cpu_after - cpu_before) * 1000.0 / total_calls;
    let per_call_ms: Vec<f64> = front_end_ms
        .iter()
        .zip(&inference_ms)
        .map(|(front_end, inference)| front_end + inference)
        .collect();
    let peak_rss = peak_rss_kb();

    let json = format!(
        concat!(
            "{{\"placement\":\"quorum-companion ort (load-dynamic, in process)\",",
            "\"startup_ms\":{:.3},\"calls\":{},\"phrases\":{},",
            "\"per_call_p50_ms\":{:.3},\"per_call_p95_ms\":{:.3},",
            "\"front_end_p50_ms\":{:.3},\"inference_p50_ms\":{:.3},",
            "\"cpu_ms_per_call\":{:.3},\"peak_rss_mb\":{},",
            "\"sanity_probability\":{:.6},",
            "\"note\":\"per-call is the Whisper front end plus int8 inference in process\"}}\n"
        ),
        startup_ms,
        calls * phrases.len(),
        phrases.len(),
        percentile(&per_call_ms, 0.5),
        percentile(&per_call_ms, 0.95),
        percentile(&front_end_ms, 0.5),
        percentile(&inference_ms, 0.5),
        cpu_ms_per_call,
        match peak_rss {
            Some(kb) => format!("{:.1}", kb / 1024.0),
            None => "null".to_string(),
        },
        sanity_probability.unwrap_or(-1.0),
    );
    if let Some(path) = json_out {
        fs::write(&path, &json).unwrap_or_else(|error| panic!("writing {path}: {error}"));
    }
    print!("{json}");
}
