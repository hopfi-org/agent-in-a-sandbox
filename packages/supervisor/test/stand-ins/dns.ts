/**
 * Stands in for looking up a host's address: every host has one that is kept for
 * examples, so that no test needs the network. It is loaded into Autopilot's own
 * process, before Autopilot, with Node's `--import`.
 */
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";

Object.assign(dns, { lookup: () => Promise.resolve({ address: "192.0.2.1", family: 4 }) });
syncBuiltinESMExports();
