import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Where Autopilot keeps its clones, logs and records on the host. */
export const autopilotHome = () => resolve(process.env["AUTOPILOT_HOME"] ?? join(homedir(), ".autopilot"));
