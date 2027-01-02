import { connect } from "node:net";
import { stripVTControlCharacters } from "node:util";
import type { Clock } from "./clock.ts";

/** How long the hosts may take to answer, in milliseconds. */
const patience = 5_000;

/** The codes that Node and npm give for a connection that failed. */
const networkError =
  /\b(ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT)\b/;

/** Whether what a program printed names a network error. A colour code right before one doesn't hide it. */
export const namesNetworkError = (output: string): boolean => networkError.test(stripVTControlCharacters(output));

/**
 * Which of these hosts this computer can't reach right now. Sandboxes reach
 * them through it, so what fails here fails there too.
 */
export async function findUnreachable(hosts: string[], clock: Clock): Promise<string[]> {
  // A pattern stands for hosts that nobody has named.
  const named = hosts.filter((host) => !host.includes("*"));
  if (named.length === 0) return [];
  const answered = new AbortController();
  const tooLate = new AbortController();
  const answers = Promise.all(named.map(async (host) => ((await reaches(host, tooLate.signal)) ? [] : [host])))
    .finally(() => { answered.abort(); });
  await clock.waitUntil(new Date(clock.now().getTime() + patience), answered.signal);
  // Once all have answered, this does nothing.
  tooLate.abort();
  return (await answers).flat();
}

function reaches(target: string, tooLate: AbortSignal): Promise<boolean> {
  const { hostname, port } = new URL(`tcp://${target}`);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname.replace(/^\[|\]$/g, ""), port: Number(port || 443) });
    const answer = (reached: boolean) => {
      socket.destroy();
      resolve(reached);
    };
    socket.on("connect", () => {
      answer(true);
    });
    socket.on("error", () => {
      answer(false);
    });
    tooLate.addEventListener("abort", () => {
      answer(false);
    }, { once: true });
  });
}
