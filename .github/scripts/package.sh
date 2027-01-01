#!/usr/bin/env bash
set -euo pipefail

tag=${RELEASE_TAG:-v$(node -p "require('./manifest.json').version")}
if [[ ! $tag =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]]; then
  echo "Expected a version tag such as v1.2.3 or v1.2.3-rc.1" >&2
  exit 1
fi
version=${tag#v}

mkdir -p dist
archive="dist/aurral-wishlist-$tag.zip"
metadata=$(mktemp -d dist/metadata.XXXXXXXX)
node --input-type=module - "$version" "$metadata" <<'NODE'
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [version, directory] = process.argv.slice(2);
for (const name of ["manifest.json", "package.json"]) {
  const data = JSON.parse(readFileSync(name, "utf8"));
  data.version = version;
  writeFileSync(join(directory, name), JSON.stringify(data, null, 2) + "\n");
}
NODE
# git archive reads tracked files from HEAD. Add the two generated files at the ZIP root.
git archive --format=zip --output="$archive" \
  --add-file="$metadata/manifest.json" --add-file="$metadata/package.json" \
  HEAD -- index.js src
temp=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/wishlist.XXXXXXXX")
unzip -q "$archive" -d "$temp"
cp -R tests "$temp/"
(
  cd "$temp"
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import plugin from "./index.js";
    import manifest from "./manifest.json" with { type: "json" };
    import pkg from "./package.json" with { type: "json" };
    assert.equal(manifest.id, "aurral-wishlist");
    assert.equal("v" + manifest.version, process.argv[1]);
    assert.equal(pkg.version, manifest.version);
    console.log("Verified packaged manifest.json and package.json at", manifest.version);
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
