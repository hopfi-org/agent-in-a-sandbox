import { connect } from "node:net";

/**
 * Which of these hosts this computer can't reach right now. Sandboxes reach
 * them through it, so what fails here fails there too.
 */
export async function findUnreachable(hosts: string[]): Promise<string[]> {
  // A pattern stands for hosts that nobody has named.
  const named = hosts.filter((host) => !host.includes("*"));
  const answers = await Promise.all(named.map(async (host) => ((await reaches(host)) ? [] : [host])));
  return answers.flat();
}

function reaches(target: string): Promise<boolean> {
  const { hostname, port } = new URL(`tcp://${target}`);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname.replace(/^\[|\]$/g, ""), port: Number(port || 443), timeout: 5_000 });
    const answer = (reached: boolean) => {
      socket.destroy();
      resolve(reached);
    };
    socket.on("connect", () => {
      answer(true);
    });
    socket.on("timeout", () => {
      answer(false);
    });
    socket.on("error", () => {
      answer(false);
    });
  });
}
