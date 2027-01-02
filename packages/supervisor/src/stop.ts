import { autopilotHome } from "./home.ts";
import { readRunStatus } from "./run-status.ts";
import { complain, say } from "./say.ts";

/**
 * Tells the active run to stop, or to quit at once, and returns the exit code. It doesn't wait for the run to end.
 * Nothing is awaited between finding the run and signalling it.
 */
export function stop(now: boolean): number {
  const { active, record } = readRunStatus(autopilotHome());
  if (!active) return noRun();
  // A record is only handed out while its run holds the run lock, so this process number is that run's.
  if (record?.pid === undefined) {
    complain(
      "A run is active, but it recorded no process number, so it can't be stopped from here. " +
        "It has only just started, is a live check or is of an older release. Try again, or press Ctrl-C where it was started.",
    );
    return 1;
  }
  try {
    process.kill(record.pid, now ? "SIGUSR2" : "SIGHUP");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return noRun();
    complain(`The run couldn't be told to stop: ${(error as Error).message}`);
    return 1;
  }
  say(
    now
      ? "Told the run to quit at once, without cleaning up."
      : "Told the run to stop: it fetches the agent's commits first. Until it has ended, `autopilot status` shows it as stopping.",
  );
  return 0;
}

function noRun(): number {
  complain("No run is active.");
  return 1;
}
