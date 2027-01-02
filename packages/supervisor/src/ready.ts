import { configFileName, parseConfig, type Config } from "./config.ts";
import { acceptTicket, readyLabel } from "./ticket.ts";
import type { Tracker } from "./tracker.ts";

/** What a run could work on now in a target repo, or why that isn't known. Its fields are documented in `docs/status.md`. */
export type Ready =
  | {
      repo: string;
      error: null;
      /** Those with at least one ticket that a run would accept, which `work` takes. */
      specs: { number: number; title: string; url: string; tickets: number[] }[];
      /** Those that `run` would accept. */
      tickets: { number: number; title: string; url: string; spec: number | null }[];
      models: { planning: string; implementation: string; review: string };
      mergePolicy: Config["mergePolicy"];
    }
  | { repo: null; error: string; specs: null; tickets: null; models: null; mergePolicy: null };

/** Reads from GitHub what is ready. It changes nothing, and throws if no run could start. */
export async function findReady(tracker: Tracker): Promise<Ready> {
  // As a run does, from `main` and never from the checkout, which may say something else.
  const source = await tracker.readMainFile(configFileName);
  if (source === null) throw new Error(`${configFileName} wasn't found on main.`);
  const { planningModel, implementationModel, reviewModel, mergePolicy } = parseConfig(source);

  const labelled = (await tracker.listTickets("open"))
    .filter(({ labels }) => labels.includes(readyLabel))
    .sort((one, other) => one.number - other.number);
  const looked = await Promise.all(
    labelled.map(async ({ number, url }) => {
      const acceptance = await acceptTicket(tracker, number, { record: () => undefined });
      if (!acceptance.accepted) return undefined;
      const parent = acceptance.tracked?.parent;
      // In another repo, its number means something else here.
      const spec = parent && parent.url === `https://${tracker.repo}/issues/${String(parent.number)}` ? parent : null;
      return { number, url, title: acceptance.title, spec };
    }),
  );
  const accepted = looked.filter((ticket) => ticket !== undefined);

  const specs = new Map<number, { number: number; title: string; url: string; tickets: number[] }>();
  for (const { number, spec } of accepted) {
    if (!spec) continue;
    const listed = specs.get(spec.number) ?? { number: spec.number, title: spec.title, url: spec.url, tickets: [] };
    listed.tickets.push(number);
    specs.set(spec.number, listed);
  }

  return {
    repo: tracker.repo,
    error: null,
    specs: [...specs.values()].sort((one, other) => one.number - other.number),
    tickets: accepted.map(({ number, title, url, spec }) => ({ number, title, url, spec: spec?.number ?? null })),
    models: { planning: planningModel, implementation: implementationModel, review: reviewModel },
    mergePolicy,
  };
}
