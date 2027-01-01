# Aurral Wishlist

Track new MusicBrainz albums until Aurral can resolve their tracks. Wishlist submits a native album request and leaves acquisition, tagging and importing to your existing workflow.

## Install in Aurral

**Settings → Plugins → Install from link** accepts the repository URL. Use this link to receive future stable updates directly in Aurral. No manual ZIP download is required.

Tested on Aurral 3.5.2 (plugin API 1, Node 26). Requires native plugin pages, admin API access, schedules, outbound HTTPS and Node's built-in SQLite. No additional service or runtime packages are needed.

1. As an administrator, open **Settings → Plugins → Install from link**.
2. Paste the repository URL below into **Link** and select **Check**.

   ```text
   https://github.com/goosepod/aurral-wishlist
   ```

3. Review the version and permissions for **Aurral Wishlist**, then select **Install**. Allow the API, schedule, page and actions.
4. Choose your [completion mode](#when-an-album-is-complete). For a dry run, disable automatic requests before adding entries. Enable the plugin and run **Test**.
5. Open **Library → Wishlist** or `/plugins/aurral-wishlist/home`. Pin the page using Aurral's navigation controls if desired. The list is shared by administrators. Background requests use Aurral's plugin admin identity.

Aurral plugins are trusted server code. Only install reviewed releases. Never put an API key in the plugin folder. Aurral supplies a local credential at runtime.

## Update through Aurral

Aurral saves the repository URL and periodically checks the [latest stable release](https://github.com/goosepod/aurral-wishlist/releases/latest). When an update appears under **Settings → Plugins**, review the changes and select **Update**. A version-specific ZIP link stays pinned to that release.

If you previously copied the plugin folder manually, use **Install from link** with the repository URL above. Choose **Update from** when offered. If Aurral 3.5.2 shows **Installed** for the same version, repeat when the next version ships. Keep the existing installation in place. Uninstalling can delete Wishlist data.

For offline installation, extract the [release ZIP](https://github.com/goosepod/aurral-wishlist/releases/latest) into `<dataDir>/plugins/aurral-wishlist/` so that `manifest.json`, `index.js` and `src/` are directly inside that folder. Manual copies require manual updates until linked.

## Add releases

Paste MusicBrainz release or release group URLs, bare MBIDs, or a mixture separated by spaces, commas or semicolons. The native field accepts 2,000 characters and the parser caps batches at 100 items. A malformed token rejects the batch. Example inputs for a single album follow.

```text
https://musicbrainz.org/release/aea2fe8b-dc0e-4f04-aa32-c684413fbc94
382aaa60-a5e9-41df-9fd5-32ca7d2637f6
```

Add runs in the background. Refresh after completion. Exact IDs are skipped immediately. Different IDs can appear as pending until MusicBrainz resolves their relationship. One resolved entry is allowed per group. A specific edition can refine a generic pending entry. Later conflicting editions are recorded as aliases and keep the first selection. To change a pending selection, remove the entry and add the desired release.

Open an album for IDs, track progress, timing, request details and the last 20 events. Check now runs immediately subject to cooldown. Check due entries processes only due work. Pause stops automatic checks, resume checks again and remove deletes local details and events. These actions do not cancel Aurral jobs.

## When an album is complete

Choose **Settings → Plugins → Aurral Wishlist → Album completion**. This controls which files count for history. Aurral continues to handle requests and playback.

| Mode | When an album moves to history |
| --- | --- |
| Automatic (default) | Uses the Aurral-managed library if no read-only folders or Main path are configured. Otherwise requires external completion. |
| Aurral-managed library | All tracks are available in Aurral's own library. Use this when Aurral manages your music, including when you also browse external folders. No external folder or importer is required. |
| External library (Main) | All tracks are available in the external library. Use this when Beets or another importer maintains your final collection. Working downloads alone never count. |

For a mixed setup, pick an explicit mode. For external completion, set the Main folder to the path visible inside Aurral, for example `/data/main`. Aurral 3.5.2 groups all read-only folders together, so external verification needs exactly one readable folder. Missing or ambiguous folders block verification. After switching modes, use **Check due entries** or wait for the scheduler to recheck tracked albums, including retained history, without resubmitting requests.

After submission or an existing request match, Wishlist checks progress on scheduler sweeps. **Owned in Aurral** and **Owned in Main** require a complete indexed tracklist and distinct available tracks from the selected source. Wishlist checks the release group and edition preference and rejects conflicting track tags. **Awaiting Aurral files** means the managed copy is unverified. **Awaiting Main import** means the working library may be complete but Main still lacks a verified set. If Beets has imported the album but the counts lag, let Aurral scan Main and choose Check now.

**Edition mismatch** means the indexed album does not match the requested identity. The details show the conflicting release. A matching group alone can include a different tracklist. Compare both release IDs in MusicBrainz before changing anything. Wishlist rechecks the local match on the catalog interval without sending another request. If MusicBrainz moves the release to a different group, verify outstanding jobs first, then remove and re-add its release ID to refresh the cached group.

On upgrade from 0.1.0, previous history entries return to the active list for a library check. Run Check due entries or wait for the scheduler. Tracking entries cannot submit a new request if a prior match disappears. Back up before migrating. To roll back to 0.1.0, restore its matching database and reconcile any subsequent requests.

## Settings

See [example settings](examples/settings.json). Configure them in Aurral.

| Key | Default | Behavior |
| --- | --- | --- |
| completion | auto | Choose `auto`, `aurral` or `readonly`. See [managed settings](examples/managed.json) and [external settings](examples/settings.json). |
| mainFolder | blank | Require this path for external completion. Ignored in Aurral-managed mode. |
| automatic | true | Submit eligible requests. When off, use Request album in the available entry. |
| hours | 6 | Interval for normal checks, bounded to 0.25–8760 hours. Changes apply on the next check. |
| exact | true | Wait for the requested edition. When off, delegate edition selection to Aurral. |
| retain | true | Keep newly completed entries. Turning this off removes them on completion and preserves submission receipts. |

Wishlist checks on add, then uses Aurral's 15-minute scheduler with persisted due times. Allow one scheduler interval of drift. Work left after eight minutes continues on a later sweep. Paused entries, authorization failures, ambiguous holdings and unresolved outcomes may require intervention. There is no retry count limit.

## Request safety

MusicBrainz lookups use entity IDs and a descriptive User-Agent. Raw IDs try release first and try group only on 404. Successful metadata stays in SQLite. Direct lookups start at least 1.2 seconds apart under normal clock conditions. Other applications sharing your IP have their own traffic. Cover Art Archive images use Aurral's image proxy.

The plugin checks Aurral's batch library lookup and request history, verifies editions and tracks, then rechecks duplicates before POSTing to `/api/library/albums/request`. Aurral can group pressings with identical tracklists. An unlisted pressing needs positive track-level identification. Edition preference cannot guarantee which files a download provider returns. Holdings outside Aurral's index cannot be detected reliably.

SQLite serializes mutations using a renewable lease and unique group key. Before transmitting a request the plugin commits an intent. Successful responses create durable receipts, even after removal. Aurral has no native idempotency key. Concurrent submissions by outside clients cannot be made atomic with the plugin.

**Submission uncertain** means the outcome could not be verified. Check Aurral's library, request history and jobs, then use Check now to reconcile. Wishlist will not automatically replay an unresolved POST. Only after confirming no request was accepted, use Review hold after the three-minute safety window, then Resume. Do not clear a hold solely because a job is slow.

## Operations and troubleshooting

- **Awaiting indexing or edition** means the catalog lacks a verified tracklist. Check the MusicBrainz links. A genuine MusicBrainz 404 for the input is retried at the normal interval.
- **Overload or network error** retries after 15, 30, 60, 120, 240 and then 360 minutes with up to one minute of jitter. Retry-After can extend this. Metadata cooldowns allow local tracking checks to continue. Direct 503 responses can include global or search-shed diagnostics. Aurral may hide upstream headers.
- **API access required** means check plugin permissions and safe mode, then Check now. **Review library match** means inspect partial holdings or ambiguous prior requests before continuing.
- **Busy** means an action or sweep holds the writer lease. Retry after it finishes. After a crash allow three minutes for expiry. Pages remain readable.
- Check the last scheduler run in the header and the Aurral log under `plugin:aurral-wishlist`. Missing artwork may mean the archive has no cover.
- **Backup** the entire `<dataDir>/plugin-data/aurral-wishlist/` folder with Wishlist disabled and idle, including `wishlist.sqlite`. This is separate from Aurral's internal database. Aurral uninstall can delete plugin data. Keep backups private.
- **Upgrade** after backing up the plugin data. Use the linked update procedure above and run **Test** afterward. Verify pages, scheduled runs and API compatibility with automatic submission off when updating Aurral. Its plugin contract is in beta.
- **Recovery** requires disabling the plugin before restoring code and data with original ownership. Reconcile requests made since the backup before enabling automatic submissions. Older backups may lack receipts. Never edit Aurral's database.

## Development

### Publish a release

1. Commit and push your changes. To include release notes, add a matching heading such as `## 0.4.0` to `CHANGELOG.md`.
2. For an optional dry run, open [Release Aurral Wishlist](https://github.com/goosepod/aurral-wishlist/actions/workflows/release.yml), choose **Run workflow** and enter the tag to simulate. Manual runs only build and test.
3. Tag the release commit and push the tag. For example, run `git tag -a v0.4.0 -m "Aurral Wishlist v0.4.0"` followed by `git push origin v0.4.0`.

The tag sets the version in the release ZIP's `manifest.json` and `package.json`. For example, `v0.4.0` produces version `0.4.0`. The MusicBrainz User-Agent reads the manifest version. No manual version edits are required. The workflow leaves the source checkout and Git history unchanged, so use the attached plugin ZIP for offline installation.

The workflow tests the extracted ZIP before publishing it with install instructions and the matching changelog entry. Prerelease tags such as `v0.4.0-rc.1` stay off the stable update channel. Use a new version for each release so Aurral detects the change.

### Test locally

Run `node --test` from the repository root on Node 26. The tests use temporary SQLite databases and mocked HTTP. They never send a live album request. For a deployment smoke test, turn automatic requests off, add a release and its group, confirm one item, pause and resume it, restart Aurral gracefully and compare details and history. Verify unrelated jobs before restoring settings.

The [upstream plugin contract](https://github.com/lklynet/aurral/blob/HEAD/backend/services/plugins/plugin-api.md) and [MusicBrainz rate limits](https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting) are useful references.
