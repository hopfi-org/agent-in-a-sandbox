import type { Clock } from "../../supervisor/src/clock.ts";
import type { Outcome } from "./view.ts";

/** Follows what Autopilot does, through the command's watch. */
export interface Follower {
  /** Something about the window may have changed: show again, and don't wait to start the watch again. */
  poke(): void;
  /** What the watch depends on has changed: start it anew. */
  restart(): void;
  dispose(): void;
}

interface Input {
  clock: Clock;
  /** Tells outcomes until it ends or `stop` is aborted, and resolves once it has ended. */
  watch: (tell: (outcome: Outcome) => void, stop: AbortSignal) => Promise<void>;
  show: (outcome: Outcome) => void;
  /** Whether the window has the focus. */
  focused: () => boolean;
}

/** In milliseconds: the pauses before a watch is started again, its limit for a first outcome, and between two redraws. */
const pause = { focused: 10_000, unfocused: 30_000 };
const longestSilence = 20_000;
const betweenRedraws = 10_000;

/** Keeps one watch running, and never more than one. */
export function follow({ clock, watch, show, focused }: Input): Follower {
  let disposed = false;
  /** As a call: it can change during any wait. */
  const isDisposed = () => disposed;
  /** Of one watch and the pause after it. */
  let round = new AbortController();
  /** Ends the pause, while there is one. */
  let resting: AbortController | undefined;
  let latest: Outcome | undefined;
  let redrawing: AbortController | undefined;

  const after = (milliseconds: number) => new Date(clock.now().getTime() + milliseconds);

  /** Shows the latest outcome, and while a run is active again and again, so that its minutes advance. */
  function draw() {
    redrawing?.abort();
    if (latest === undefined) return;
    show(latest);
    if (!("status" in latest && latest.status.active)) return;
    const { signal } = (redrawing = new AbortController());
    void clock.waitUntil(after(betweenRedraws), signal).then(() => {
      if (!signal.aborted) draw();
    });
  }

  function take(outcome: Outcome) {
    latest = outcome;
    draw();
  }

  async function watchOnce(restarted: AbortSignal) {
    const silent = new AbortController();
    const heard = new AbortController();
    const stop = AbortSignal.any([restarted, silent.signal]);
    const limit = AbortSignal.any([stop, heard.signal]);
    void clock.waitUntil(after(longestSilence), limit).then(() => {
      if (limit.aborted) return;
      silent.abort();
      take({ problem: "`autopilot status` didn't answer in time. It is started again shortly." });
    });
    try {
      await watch((outcome) => {
        if (stop.aborted) return;
        heard.abort();
        take(outcome);
      }, stop);
    } catch {
      if (!stop.aborted) take({ problem: "Autopilot's status couldn't be read." });
    }
    heard.abort();
  }

  async function run() {
    while (!isDisposed()) {
      const { signal } = (round = new AbortController());
      await watchOnce(signal);
      if (signal.aborted) continue;
      resting = new AbortController();
      await clock.waitUntil(after(focused() ? pause.focused : pause.unfocused), AbortSignal.any([signal, resting.signal]));
      resting = undefined;
    }
  }
  void run();

  function end() {
    // What the old watch said may not hold any more.
    latest = undefined;
    redrawing?.abort();
    round.abort();
  }

  return {
    poke() {
      if (disposed) return;
      draw();
      resting?.abort();
    },
    restart: end,
    dispose() {
      disposed = true;
      end();
    },
  };
}
