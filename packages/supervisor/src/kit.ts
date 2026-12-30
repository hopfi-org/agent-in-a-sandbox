import { join } from "node:path";

/** The sandbox kit, on the host. */
export const kit = join(import.meta.dirname, "../../../sandbox/kit");

/** The directory in a sandbox where the kit puts the agent's files. */
export const agentFiles = "/usr/local/share/autopilot";
