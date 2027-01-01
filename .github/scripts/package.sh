#!/usr/bin/env bash
set -euo pipefail

version=$(node -p "require('./manifest.json').version")
tag=${RELEASE_TAG:-v$version}
if [[ ! $tag =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]]; then
  echo "Expected a version tag such as v1.2.3 or v1.2.3-rc.1" >&2
  exit 1
fi
if [[ $tag != "v$version" || $(node -p "require('./package.json').version") != "$version" ]]; then
  echo "Tag, manifest.json and package.json versions must agree" >&2
  exit 1
fi

mkdir -p dist
archive="dist/aurral-wishlist-$tag.zip"
git archive --format=zip --output="$archive" HEAD -- manifest.json index.js src
temp=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/wishlist.XXXXXXXX")
unzip -q "$archive" -d "$temp"
cp -R tests "$temp/"
(
  cd "$temp"
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import plugin from "./index.js";
    import manifest from "./manifest.json" with { type: "json" };
    assert.equal(manifest.id, "aurral-wishlist");
    assert.equal("v" + manifest.version, process.argv[1]);
    for (const action of manifest.actions) assert.equal(typeof plugin.actions[action.id], "function");
  ' "$tag"
  node --test
)
sha256sum "$archive"

node --input-type=module - "$version" >dist/notes.md <<'NODE'
import { readFileSync } from "node:fs";
const version = process.argv[2];
const sections = readFileSync("CHANGELOG.md", "utf8").split(/^## /m);
const section = sections.find(s => s.split(/\s/)[0] === version);
if (section) console.log(section.slice(version.length).trim() + "\n");
console.log("### Install or update in Aurral\n");
console.log("In **Settings → Plugins → Install from link**, paste the repository URL and choose **Check → Install**. Enable Wishlist and open **Library → Wishlist**.\n");
console.log("https://github.com/goosepod/aurral-wishlist\n");
console.log("Already linked? Choose **Update** under **Settings → Plugins** when the new stable version appears. Back up plugin data before upgrading.");
if (version.includes("-")) console.log("\nThis is a prerelease. Use the attached ZIP for testing. The repository URL follows stable releases.");
NODE
