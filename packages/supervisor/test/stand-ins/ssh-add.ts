/** Stands in for `ssh-add` in a sandbox that has no SSH agent. */
console.error("Could not open a connection to your authentication agent.");
process.exitCode = 2;
