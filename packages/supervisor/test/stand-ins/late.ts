/**
 * Lets each SIGINT come a second after the one before, as far as the process can
 * tell. It is loaded into a process of Autopilot's own, before Autopilot, with
 * Node's `--import`.
 */
const now = performance.now.bind(performance);
let late = 0;
process.on("SIGINT", () => {
  late += 1_000;
});
performance.now = () => now() + late;
