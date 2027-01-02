# Installing and releasing Autopilot

Autopilot runs from a release, installed outside any checkout. It can then work on its own repo without changing itself: a merged change takes effect only when you upgrade ([why](adr/0005-autopilot-runs-from-a-pinned-release.md)). Only the live check before a release, and the build of the [VS Code extension](vscode.md), run from a checkout.

Releases have no dependencies to install. You need Node 24, at least 24.3, or another version that [package.json](../package.json) allows. Each version has its own folder in `~/.autopilot/releases`, and the link `~/.local/bin/autopilot` decides which one runs. `~/.local/bin` must be on your `PATH`. First [set up your Mac](setup.md).

[Releases on GitHub](https://github.com/hopfi-org/agent-in-a-sandbox/releases) lists the versions.

## Install or upgrade

Set the version you want, then run the rest as it is:

```
version=v0.4.0

folder=~/.autopilot/releases/$version
[ ! -e "$folder" ] &&
  mkdir -p "$folder.partial" ~/.local/bin &&
  gh release download "$version" --repo hopfi-org/agent-in-a-sandbox --archive tar.gz --output "$folder.tar.gz" --clobber &&
  tar -xzf "$folder.tar.gz" --strip-components 1 -C "$folder.partial" &&
  mv "$folder.partial" "$folder" &&
  rm "$folder.tar.gz" &&
  ln -sfn "$folder/packages/supervisor/src/cli.ts" ~/.local/bin/autopilot
```

If a step fails, the installed version stays as it was. Nothing happens if you already have that version: switch to it as described below.

**Check it:** `autopilot --version` prints the version without the `v`.

If you use the [VS Code extension](vscode.md#keep-it-in-step), install that of the same version.

A run that is already going on finishes with the version it started with.

## Go back to an earlier version

Every version you installed is still there. A folder that ends in `.partial` is from an installation that failed. Point the link at the one you want:

```
ls ~/.autopilot/releases
version=v0.1.0
ln -sfn ~/.autopilot/releases/$version/packages/supervisor/src/cli.ts ~/.local/bin/autopilot
```

If you use the VS Code extension, [take it back too](vscode.md#keep-it-in-step).

To remove a version you no longer need, delete its folder. `~/.autopilot` also holds the installed versions, next to Autopilot's own data, so deleting all of it removes them too.

## Make a release

1. Set the new version, for example `0.3.0`, in `packages/supervisor/package.json`, `packages/vscode/package.json`, `package-lock.json` and `packages/supervisor/test/cli.test.ts`, and in the install commands above. Merge that through a pull request.
2. In a checkout of this repo, run the block below with the name of your throwaway repo. It builds the [VS Code extension](vscode.md), runs the [live check](live-check.md) on `main` and releases exactly that commit with the extension attached, but only if every point passes, nothing in the checkout is changed and the version is new.

   ```
   throwaway=<owner>/autopilot-live-check

   git switch main && git pull --ff-only &&
     [ -z "$(git status --porcelain)" ] &&
     commit=$(git rev-parse HEAD) &&
     version=v$(node packages/supervisor/src/cli.ts --version) &&
     [ -z "$(git ls-remote origin "refs/tags/$version")" ] &&
     npm ci --ignore-scripts &&
     built=$(mktemp -d) &&
     node packages/vscode/src/build.ts "$built/autopilot.vsix" &&
     node packages/supervisor/src/cli.ts live-check "$throwaway" &&
     gh release create "$version" "$built/autopilot.vsix" --target "$commit" --generate-notes
   ```

If the extension changed, you can [try it by hand](vscode-check.md) in real VS Code. That is optional, and no release waits for it.
