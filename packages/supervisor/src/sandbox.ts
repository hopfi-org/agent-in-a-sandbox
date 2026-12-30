import { randomBytes } from "node:crypto";
import type { EventLog } from "./event-log.ts";
import { kit } from "./kit.ts";
import type { Sbx } from "./sbx.ts";

/** A sandbox is named after what it is for, plus a random part that keeps clear of a kept one. */
export const sandboxName = (purpose: string) => `autopilot-${purpose}-${randomBytes(3).toString("hex")}`;

/** Makes a fresh sandbox with its own clone of the repo. `shell` is one without an agent. */
export async function createSandbox(
  sbx: Sbx,
  log: EventLog,
  { name, agent, clone }: { name: string; agent: "claude" | "shell"; clone: string },
): Promise<void> {
  const options = ["--clone", "--name", name, "--kit", kit, "--skills", "off", "--static-mcp", "none"];
  await sbx.callOrThrow(["create", ...options, agent, "."], { cwd: clone });
  log.record("sandbox.created", { sandbox: name });
}

/** Lets this one sandbox reach these hosts, beyond what its kits open. */
export async function allowHosts(sbx: Sbx, log: EventLog, sandbox: string, hosts: string[]): Promise<void> {
  const unique = [...new Set(hosts)];
  if (unique.length === 0) return;
  await sbx.callOrThrow(["policy", "allow", "network", unique.join(","), "--sandbox", sandbox]);
  log.record("hosts.allowed", { sandbox, hosts: unique });
}

/** Deletes a sandbox and says whether that worked. */
export async function removeSandbox(sbx: Sbx, log: EventLog, sandbox: string): Promise<boolean> {
  const removed = (await sbx.call(["rm", "--force", sandbox])).exitCode === 0;
  log.record(removed ? "sandbox.deleted" : "sandbox.kept", { sandbox });
  return removed;
}
