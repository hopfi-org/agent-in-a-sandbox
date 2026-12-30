# Autopilot runs from a pinned release, even on its own repo

When dogfooding, Autopilot edits its own source. The running Autopilot is therefore always a released version installed separately from the checkout being edited, and a merged change takes effect only when a human upgrades. This gives up instant self-improvement in exchange for a known-good version to return to.
