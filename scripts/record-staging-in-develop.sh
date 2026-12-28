#!/usr/bin/env bash
# Records origin/staging as merged into the checked-out develop, without a change of content.
#
# Usage: record-staging-in-develop.sh   (publish.yaml, stable release, on develop after the sync of main)
# The sync of a stable release brings main into develop, and with it the staging commit that main released. When staging
# took a newer release from develop since then, develop and staging would share two merge bases: that older staging commit
# and the newer develop commit. scripts/release-ancestry.sh refuses such a pull request develop -> staging, because
# GitHub may report a false conflict for it. With staging's tip merged as well there is one merge base again.
# Staging only ever takes merges of develop, so its content is on develop already and `-s ours` loses nothing. A staging
# with a commit of its own is left alone: the ancestry check then names the repair, and the npm release goes on.
set -euo pipefail

if ! git fetch --quiet origin '+refs/heads/staging:refs/remotes/origin/staging'; then
  echo "::warning::staging could not be read, so it is not recorded as merged."
  exit 0
fi
if git merge-base --is-ancestor origin/staging HEAD; then
  echo "develop already contains staging."
  exit 0
fi
own=$(git rev-list --no-merges HEAD..origin/staging)
if [ -n "$own" ]; then
  echo "::warning::staging has commits that develop lacks, so it is not recorded as merged: ${own//$'\n'/ }"
  exit 0
fi
git merge --quiet --no-ff -s ours -m 'chore: record staging in develop after release' origin/staging
echo "Recorded staging $(git rev-parse --short origin/staging) in develop."
