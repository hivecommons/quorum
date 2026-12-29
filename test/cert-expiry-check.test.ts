import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * #479: a failed meetings certificate renewal was silent until expiry. The scheduled
 * quorum-cert-expiry workflow runs .github/scripts/cert-expiry-check.sh against the served
 * certificates; these tests run the script against local openssl servers so it cannot report a
 * host healthy without having read and verified that host's certificate.
 */

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const script = new URL("../.github/scripts/cert-expiry-check.sh", import.meta.url).pathname;
const workflow = read("../.github/workflows/quorum-cert-expiry.yml");
const runbook = read("../runbooks/certificate-renewal.md");
const HOST = "meetings-gw.example.test";

const dir = mkdtempSync(join(tmpdir(), "cert-expiry-"));
const servers: ChildProcess[] = [];

function openssl(...args: string[]): void {
  const result = spawnSync("openssl", args, { cwd: dir, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`openssl ${args.join(" ")}: ${result.stderr}`);
}

/** A leaf for `name` signed by the test CA, valid for `days`. */
function leaf(file: string, name: string, days: number): void {
  openssl(
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    `${file}.key`,
    "-subj",
    `/CN=${name}`,
    "-out",
    `${file}.csr`,
  );
  openssl(
    "x509",
    "-req",
    "-in",
    `${file}.csr`,
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-days",
    String(days),
    "-extfile",
    `${file}.ext`,
    "-out",
    `${file}.pem`,
  );
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Serves `file`'s certificate on a local port until the suite ends. */
async function serve(file: string): Promise<number> {
  const port = await freePort();
  const server = spawn(
    "openssl",
    [
      "s_server",
      "-quiet",
      "-accept",
      `127.0.0.1:${port}`,
      "-cert",
      `${file}.pem`,
      "-key",
      `${file}.key`,
    ],
    { cwd: dir, stdio: ["pipe", "ignore", "ignore"] },
  );
  servers.push(server);
  for (let i = 0; i < 100; i++) {
    const up = await new Promise<boolean>((resolve) => {
      const probe = spawn("bash", ["-c", `exec 3<>/dev/tcp/127.0.0.1/${port}`]);
      probe.on("exit", (code) => resolve(code === 0));
    });
    if (up) return port;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`openssl s_server did not listen on ${port}`);
}

function check(connect: string, host = HOST): { status: number | null; stdout: string } {
  const result = spawnSync("bash", [script, host], {
    encoding: "utf8",
    env: { ...process.env, CERT_CONNECT: connect, CERT_CA_FILE: join(dir, "ca.pem") },
  });
  return { status: result.status, stdout: result.stdout };
}

const ports: Record<string, number> = {};

beforeAll(async () => {
  openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "ca.key",
    "-subj",
    "/CN=test CA",
    "-days",
    "365",
    "-out",
    "ca.pem",
  );
  for (const [file, name, days] of [
    ["fresh", HOST, 90],
    ["expiring", HOST, 10],
    ["wrongname", "other.example.test", 90],
  ] as const) {
    spawnSync("bash", ["-c", `printf 'subjectAltName=DNS:%s\\n' '${name}' > ${file}.ext`], {
      cwd: dir,
    });
    leaf(file, name, days);
    ports[file] = await serve(file);
  }
  // Signed by nobody the check trusts, like ingress-nginx's fake certificate.
  openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "self.key",
    "-subj",
    `/CN=${HOST}`,
    "-addext",
    `subjectAltName=DNS:${HOST}`,
    "-days",
    "365",
    "-out",
    "self.pem",
  );
  ports.self = await serve("self");
}, 60_000);

afterAll(() => {
  for (const server of servers) server.kill();
  rmSync(dir, { recursive: true, force: true });
});

describe("cert-expiry-check.sh", () => {
  it("passes a verified certificate with more than 21 days left", () => {
    const { status, stdout } = check(`127.0.0.1:${ports.fresh}`);
    expect(stdout).toMatch(new RegExp(`^OK ${HOST} `));
    expect(status).toBe(0);
  });

  it("fails a certificate with under 21 days left", () => {
    const { status, stdout } = check(`127.0.0.1:${ports.expiring}`);
    expect(stdout).toMatch(new RegExp(`^RENEW ${HOST} .* \\(under 21 days left\\)$`, "m"));
    expect(stdout).toContain("runbooks/certificate-renewal.md");
    expect(status).toBe(1);
  });

  it("fails a certificate issued for another name", () => {
    expect(check(`127.0.0.1:${ports.wrongname}`).status).toBe(1);
  });

  it("fails a certificate that does not chain to a trusted root", () => {
    expect(check(`127.0.0.1:${ports.self}`).status).toBe(1);
  });

  it("fails an unreachable host", async () => {
    const { status, stdout } = check(`127.0.0.1:${await freePort()}`);
    expect(stdout).toContain(`RENEW ${HOST} (unreachable`);
    expect(status).toBe(1);
  });

  it("refuses to run with no hosts", () => {
    expect(spawnSync("bash", [script], { encoding: "utf8" }).status).toBe(2);
  });
});

describe("quorum-cert-expiry workflow", () => {
  it("runs on a schedule and on demand", () => {
    expect(workflow).toMatch(/^ {2}schedule:\n {4}- cron: "[^"]+"$/m);
    expect(workflow).toMatch(/^ {2}workflow_dispatch:$/m);
  });

  it("checks every host the runbook names, and nothing passes it secrets", () => {
    const hosts = /for h in ([\w -]+); do/.exec(runbook)?.[1]?.split(" ") ?? [];
    expect(hosts).toEqual(["meetings-gw", "stt-gw", "tts-gw"]);
    for (const host of hosts) expect(workflow).toContain(`${host}.hivecommons.dev`);
    expect(workflow).not.toContain("secrets.");
    expect(workflow).toContain("runbooks/certificate-renewal.md");
  });

  it("is what the runbook points operators at", () => {
    expect(runbook).toContain("quorum-cert-expiry.yml");
    expect(runbook).not.toContain("Nothing runs this on a schedule");
  });
});
