#!/usr/bin/env bash
# Publish a Greenware release (maintainers): scripts/release.sh v0.5.0 [notes-file]
# Checks that main is clean and at origin/main, that the version in src/version.ts matches the tag, and
# that `bun run check` passes; then tags it and uploads the two files the installer and `gw update` use:
# greenware.tar.gz (git archive of the tag, top folder greenware/) and install.sh.
set -euo pipefail
TAG="${1:?usage: scripts/release.sh vX.Y.Z [notes-file]}"
NOTES="${2:-}"
cd "$(dirname "$0")/.."
case "$TAG" in v[0-9]*.[0-9]*.[0-9]*) ;; *) echo "tag must look like v1.2.3" >&2; exit 1;; esac
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "release from main" >&2; exit 1; }
git fetch -q origin
[ -z "$(git status --porcelain)" ] || { echo "working tree not clean" >&2; exit 1; }
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "main isn't at origin/main" >&2; exit 1; }
v="$(sed -n 's/.*VERSION = "\(.*\)".*/\1/p' src/version.ts)"
[ "v$v" = "$TAG" ] || { echo "src/version.ts says $v, not ${TAG#v}" >&2; exit 1; }
bun run check
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
git archive --prefix=greenware/ -o "$out/greenware.tar.gz" HEAD
cp scripts/install.sh "$out/install.sh"
if [ -n "$NOTES" ]; then notes=(--notes-file "$NOTES"); else notes=(--generate-notes); fi
gh release create "$TAG" --target "$(git rev-parse HEAD)" --title "Greenware $TAG" --latest "${notes[@]}" \
  "$out/greenware.tar.gz" "$out/install.sh"
