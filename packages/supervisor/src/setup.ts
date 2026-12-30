import { join } from "node:path";
import type { Sbx } from "./sbx.ts";

const guide = join(import.meta.dirname, "../../../docs/setup.md");

interface Rule {
  applies_to: string;
  resource_type: string;
  decision: string;
  status: string;
  resources: string[];
}

/** What is missing on this machine, with the fix, or null if a run can start. */
export async function findSetupProblem(sbx: Sbx): Promise<string | null> {
  let problem: string | null;
  try {
    problem = await check(sbx);
  } catch (error) {
    problem = `sbx could not be checked: ${(error as Error).message}.`;
  }
  return problem === null ? null : `${problem} See ${guide}.`;
}

async function check(sbx: Sbx): Promise<string | null> {
  const diagnosis = await sbx.call(["diagnose", "--json"]);
  if (diagnosis.exitCode === null) return "sbx is not installed.";
  const { checks } = JSON.parse(diagnosis.stdout) as { checks: { id: string; status: string }[] };
  if (!checks.some((c) => c.id === "authentication" && c.status === "pass")) {
    return "sbx is not signed in. Run `sbx login`.";
  }

  const { secrets } = JSON.parse(await sbx.callOrThrow(["secret", "ls", "--json"])) as {
    secrets: { name: string; secret: string }[];
  };
  // An API key would be billed per token, so only a subscription login counts.
  if (!secrets.some((s) => s.name === "anthropic" && s.secret === "(oauth configured)")) {
    return "No Claude subscription login is stored in sbx.";
  }

  if (secrets.some((s) => s.name === "github")) {
    return "sbx stores a GitHub secret, which sandboxes would be able to use. Remove it with `sbx secret rm github`.";
  }

  const { rules } = JSON.parse(await sbx.callOrThrow(["policy", "ls", "--json"])) as { rules: Rule[] };
  const open = rules.filter(
    (r) => r.applies_to === "all" && r.resource_type === "network" && r.decision === "allow" && r.status === "active",
  );
  if (open.length > 0) {
    const hosts = open.flatMap((r) => r.resources).length;
    return `The base network policy of sbx allows ${String(hosts)} hosts for every sandbox; it must block everything by default.`;
  }
  return null;
}
