import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

/** The Python program embedded in the CronJob, with the YAML block indentation removed. */
function sweeperScript(): string {
  const manifest = readFileSync(new URL("../deploy/lke/retention.yaml", import.meta.url), "utf8");
  const block = /^( *)- -c\n\1- \|\n((?:(?:\1 {2}.*)?(?:\n|$))+)/m.exec(manifest);
  if (!block) throw new Error("sweeper script not found in retention.yaml");
  const [, indent = "", body = ""] = block;
  return body.replace(new RegExp(`^${indent}  `, "gm"), "");
}

/** Runs the sweeper against a stub gateway that answers 500 to every request `fails` matches. */
async function sweep(fails: (method: string, url: string) => boolean) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const { method = "", url = "" } = req;
    requests.push(`${method} ${url}`);
    const meetings = url.includes("platform=google_meet")
      ? ["old-1", "old-2"].map((id) => ({
          native_meeting_id: id,
          ended_at: "2000-01-01T00:00:00Z",
        }))
      : [];
    res.statusCode = fails(method, url) ? 500 : 200;
    res.end(JSON.stringify({ meetings }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const child = spawn("python3", ["-c", sweeperScript()], {
      env: {
        PATH: process.env.PATH,
        GATEWAY_URL: `http://127.0.0.1:${port}`,
        "api-key": "test-key",
        RETENTION_DAYS: "7",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    return { code, stdout, stderr, requests };
  } finally {
    server.close();
  }
}

describe("deploy/lke retention sweeper failures", () => {
  it("exits zero when every request succeeds", async () => {
    const result = await sweep(() => false);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("retention sweep: 2 deleted, 0 within 7 days");
    expect(result.code).toBe(0);
  });

  it("keeps sweeping after a failed list, then exits non-zero", async () => {
    const result = await sweep((_method, url) => url.includes("platform=google_meet"));
    expect(result.requests).toContain("GET /bots?platform=zoom&limit=100");
    expect(result.stderr).toContain("google_meet: list failed");
    expect(result.stdout).toContain("retention sweep: 0 deleted");
    expect(result.code).toBe(1);
  });

  it("keeps sweeping after a failed delete, then exits non-zero", async () => {
    const result = await sweep((method, url) => method === "DELETE" && url.endsWith("old-1"));
    expect(result.requests).toContain("DELETE /meetings/google_meet/old-2");
    expect(result.stderr).toContain("google_meet/old-1: delete failed");
    expect(result.stdout).toContain("retention sweep: 1 deleted");
    expect(result.code).toBe(1);
  });
});
