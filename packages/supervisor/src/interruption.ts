/** What the outcome says of an interrupted run. */
export const interruptedText = "The run was interrupted.";

/** A closing terminal, or `npm run`, sends its signal twice within a few milliseconds. */
const sameInterruption = 300;

const ignore = () => undefined;

const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** What a user does to stop a run: Ctrl-C, closing the terminal or ending the process. */
export interface Interruption {
  /** Aborted the first time: the run stops where it can do so without losing work. */
  signal: AbortSignal;
  /** Aborted the second time: the user doesn't want to wait for that. */
  insisted: AbortSignal;
  /** Leaves later signals to the system again. */
  stopListening: () => void;
}

export function listenForInterruption(): Interruption {
  const interrupted = new AbortController();
  const insisted = new AbortController();
  let first = 0;
  const onSignal = (signal: NodeJS.Signals) => {
    if (interrupted.signal.aborted) {
      // Nobody who closes the terminal is waiting.
      if (signal !== "SIGHUP" && performance.now() - first > sameInterruption) insisted.abort();
      return;
    }
    first = performance.now();
    interrupted.abort(new Error(interruptedText));
    console.error("Stopping: the agent's commits are fetched first. Interrupt again to quit at once.");
  };
  // With its terminal closed, writing fails. That mustn't end the run halfway.
  // Listened for only once, however many runs there are in one process.
  for (const stream of [process.stdout, process.stderr]) stream.off("error", ignore).on("error", ignore);
  for (const signal of signals) process.on(signal, onSignal);
  return {
    signal: interrupted.signal,
    insisted: insisted.signal,
    stopListening: () => {
      for (const signal of signals) process.off(signal, onSignal);
    },
  };
}
