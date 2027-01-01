import type { Programs } from "./process.ts";

/** Tells a user who isn't looking at the terminal that the command waits for them. */
export interface Notifier {
  /** Takes only the number of things to do, so that no text from GitHub or an agent can get in. It throws if nothing could be shown. */
  waiting(things: number): Promise<void>;
}

/** How long showing one may take, in milliseconds. */
const patience = 10_000;

/** Notifications of macOS. */
export const macNotifier = (programs: Programs): Notifier => ({
  async waiting(things) {
    const text = `${String(things)} ${things === 1 ? "thing" : "things"} to do`;
    const script = `display notification "${text}" with title "Autopilot"`;
    const { exitCode, stderr } = await programs.execute("osascript", ["-e", script], { timeout: patience });
    if (exitCode === 0) return;
    const how = exitCode === null ? "couldn't be started or was stopped" : `ended with exit code ${String(exitCode)}`;
    throw new Error(`osascript ${how}. ${stderr.trim()}`.trim());
  },
});
