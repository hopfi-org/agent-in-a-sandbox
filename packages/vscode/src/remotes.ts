/** `https://host/owner/name` and `ssh://user@host/owner/name`, or the short `user@host:owner/name` of SSH. */
const forms = [/^(?:https?|ssh|git):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/, /^(?:[^@/:]+@)?([^/:]{2,}):([^/]+)\/([^/]+?)(?:\.git)?\/?$/];

/** The repo that a remote's URL names, as `host/owner/name`, or null if it names none on a host. */
export function repoOf(url: string): string | null {
  for (const form of forms) {
    const [, host, owner, name] = form.exec(url) ?? [];
    if (host !== undefined && owner !== undefined && name !== undefined) return `${host}/${owner}/${name}`;
  }
  return null;
}
