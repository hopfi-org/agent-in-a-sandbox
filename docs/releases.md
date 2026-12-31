# Installing and releasing Autopilot

Autopilot always runs from a release, installed outside any checkout. It can then work on its own repo without changing itself: a merged change takes effect only when you upgrade ([why](adr/0005-autopilot-runs-from-a-pinned-release.md)).

A release needs only Node, in a version that [package.json](../package.json) allows. Each version has its own folder in `~/.local/share/autopilot`, and the link `~/.local/bin/autopilot` decides which one runs. `~/.local/bin` must be on your `PATH`. First [set up your Mac](setup.md).

[Releases on GitHub](https://github.com/hopfi-org/agent-in-a-sandbox/releases) lists the versions.

## Install or upgrade

Set the version you want, then run the rest as it is:

```
version=v0.1.0

folder=~/.local/share/autopilot/$version
mkdir -p "$folder" ~/.local/bin &&
  gh release download "$version" --repo hopfi-org/agent-in-a-sandbox --archive tar.gz --output "$folder/release.tar.gz" --clobber &&
  tar -xzf "$folder/release.tar.gz" --strip-components 1 -C "$folder" &&
  ln -sfn "$folder/packages/supervisor/src/cli.ts" ~/.local/bin/autopilot
```

If a step fails, the installed version stays as it was.

**Check it:** `autopilot --version` prints the version without the `v`.

A run that is already going on finishes with the version it started with.

## Go back to an earlier version

Every version you installed is still there. Point the link at the one you want:

```
ls ~/.local/share/autopilot
version=v0.1.0
ln -sfn ~/.local/share/autopilot/$version/packages/supervisor/src/cli.ts ~/.local/bin/autopilot
```

To remove a version you no longer need, delete its folder.

## Make a release

1. Set the new version in `packages/supervisor/package.json`, for example `0.2.0`, and in `packages/supervisor/test/cli.test.ts`. Merge that through a pull request.
2. In a checkout of `main` with nothing changed, run the [live check](live-check.md). Every point must pass:

   ```
   git switch main
   git pull
   git status --short
   node packages/supervisor/src/cli.ts live-check <owner>/autopilot-live-check
   ```
3. Release exactly the commit that you checked:

   ```
   gh release create v0.2.0 --target "$(git rev-parse HEAD)" --generate-notes
   ```
