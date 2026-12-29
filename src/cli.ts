import { loadConfig, loadEgress, type Config } from "./config.js";
import { installEgress, type TunnelFailureListener } from "./egress/index.js";
import { createLogger, parseLevel, type Logger } from "./log.js";
import { Metrics } from "./metrics.js";
import { startQuorum, type AdapterFactory, type RunningQuorum } from "./app.js";
import { CONTRACT_VERSION, VERSION } from "./version.js";
import { discordAdapters } from "./discord/index.js";
import { runProbe } from "./probe.js";

const USAGE = `quorum ${VERSION} (${CONTRACT_VERSION})

Usage:
  quorum serve      Run the MCP server (configuration from QUORUM_* env vars; see README)
  quorum probe      Join disposable meetings and assert live transcript within bounds (see README)
  quorum version    Print the version
  quorum help       Show this help
`;

export interface CliIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: Record<string, string | undefined>;
  logger?: Logger;
  adapters?: AdapterFactory;
}

/** Routes outbound connections through the configured proxy, if any. Returns the undo. */
function startEgress(
  config: Pick<Config, "egressProxy" | "noProxy">,
  onTunnelFailure: TunnelFailureListener,
): () => void {
  return config.egressProxy
    ? installEgress(config.egressProxy, config.noProxy, onTunnelFailure)
    : () => undefined;
}

/** Returns an exit code, or a running server for `serve`. */
export async function main(argv: string[], io: CliIo): Promise<number | RunningQuorum> {
  const cmd = argv[0] ?? "help";
  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    io.out(`${VERSION}\n`);
    return 0;
  }
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    io.out(USAGE);
    return 0;
  }
  if (cmd === "probe") {
    let stopEgress: () => void;
    try {
      stopEgress = startEgress(loadEgress(io.env), (target, error) =>
        io.err(`quorum probe: no tunnel to ${target}: ${error.message}\n`),
      );
    } catch (err) {
      io.err(`quorum probe: ${(err as Error).message}\n`);
      return 2;
    }
    try {
      return await runProbe(argv.slice(1), io);
    } finally {
      stopEgress();
    }
  }
  if (cmd !== "serve") {
    io.err(`unknown command: ${cmd}\n\n${USAGE}`);
    return 2;
  }
  let config;
  try {
    config = loadConfig(io.env);
  } catch (err) {
    io.err(`quorum: ${(err as Error).message}\n`);
    return 2;
  }
  const log = io.logger ?? createLogger(parseLevel(config.logLevel));
  const { egressProxy } = config;
  if (egressProxy) {
    log.info("outbound connections go through the egress proxy", { ...egressProxy });
    if (egressProxy.protocol === "http" && config.discordTokenFile) {
      log.warn(
        "an HTTP egress proxy cannot carry Discord voice audio (UDP), which is sent directly; use a socks5:// proxy where direct UDP is blocked",
      );
    }
  }
  const metrics = new Metrics();
  const stopEgress = startEgress(config, (target, error) => {
    metrics.egressTunnelFailed();
    log.warn("egress proxy tunnel failed", { target, error: error.message });
  });
  try {
    const running = await startQuorum(config, log, io.adapters ?? discordAdapters(), metrics);
    return {
      ...running,
      close: async () => {
        await running.close();
        stopEgress();
      },
    };
  } catch (err) {
    stopEgress();
    io.err(`quorum: ${(err as Error).message}\n`);
    return 1;
  }
}
