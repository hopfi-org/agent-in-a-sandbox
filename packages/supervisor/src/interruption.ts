const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** What a user does to stop a run: Ctrl-C, closing the terminal or ending the process. */
export interface Interruption {
  /** Aborted the first time: the run stops where it can do so without losing work. */
  signal: AbortSignal;
  /** Aborted the second time: the user doesn't want to wait for that. */
  insisted: AbortSignal;
  /** Leaves later signals to the system again. */
  ignore: () => void;
}

export function listenForInterruption(): Interruption {
  const interrupted = new AbortController();
  const insisted = new AbortController();
  const onSignal = () => {
    if (interrupted.signal.aborted) {
      insisted.abort();
      return;
    }
    interrupted.abort(new Error("The run was interrupted."));
    console.error("Stopping: the agent's commits are fetched first. Interrupt again to quit at once.");
  };
  // With its terminal closed, writing fails. That mustn't end the run halfway.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
  for (const signal of signals) process.on(signal, onSignal);
  return {
    signal: interrupted.signal,
    insisted: insisted.signal,
    ignore: () => {
      for (const signal of signals) process.off(signal, onSignal);
    },
  };
}
