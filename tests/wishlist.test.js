import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.js";
import manifest from "../manifest.json" with { type: "json" };
import { open, minute } from "../src/store.js";
import { parse } from "../src/client.js";
import { DatabaseSync } from "node:sqlite";

const release = "aea2fe8b-dc0e-4f04-aa32-c684413fbc94";
const rg = "382aaa60-a5e9-41df-9fd5-32ca7d2637f6";
const url = "https://musicbrainz.org/release/" + release;
const group = "https://musicbrainz.org/release-group/" + rg;
const original = global.fetch;
let ctx, mock, posts, reads;
const add = (identifiers = url) =>
  plugin.actions.add({ ...ctx, values: { identifiers } });
const act = (action, entry = 1) =>
  plugin.actions[action]({ ...ctx, payload: { entry } });
const view = (page = "home") => plugin.page({ ...ctx, page });
function storage(fn) {
  const db = open(ctx.dataFolder);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const list = () => storage((db) => db.list());
const one = () => list()[0];
beforeEach(() => {
  ctx = {
    user: { role: "admin" },
    settings: {},
    page: "home",
    dataFolder: mkdtempSync(join(tmpdir(), "wishlist-")),
    api: { url: "http://127.0.0.1:3001/api", key: "test-key" },
  };
  mock = {};
  posts = [];
  reads = 0;
  global.fetch = async (address, options) => {
    const path = new URL(address).pathname;
    if (path.startsWith("/ws/")) {
      assert.equal(options.headers["X-Api-Key"], undefined);
      assert.equal(options.headers["User-Agent"].split(" ")[0], "AurralWishlist/" + manifest.version);
      reads++;
      if (mock.mb) return mock.mb();
      if (path.endsWith("/release/" + rg))
        return Response.json({}, { status: 404 });
      const edition = path.includes("/release/");
      return Response.json({
        id: edition ? release : rg,
        title: "Deep Rising",
        date: "2016-07-11",
        "artist-credit": [
          {
            artist: {
              name: "Various Artists",
              id: "89ad4ac3-39f7-470e-963a-56509c546377",
            },
          },
        ],
        ...(edition ? { "release-group": { id: rg } } : {}),
      });
    }
    assert.equal(options.headers["X-Api-Key"], "test-key");
    if (path.endsWith("/library/albums/42"))
      return Response.json({
        id: 42,
        releaseGroupMbid: rg,
        mbid: mock.edition || release,
        albumName: "Test edition",
      });
    if (path.endsWith("/read-only-folders")) {
      mock.folderCalls = (mock.folderCalls || 0) + 1;
      return Response.json({
        folders: mock.folders || [{ path: "/main", readable: true }],
        scanning: !!mock.scanning,
      });
    }
    if (path.endsWith("/library")) {
      const q = new URL(address).searchParams;
      assert.equal(q.get("source"), mock.expectedSource || "readonly");
      assert.equal(q.get("albumId"), "42");
      const page = Number(q.get("page"));
      const tracks = Array.from({ length: mock.main || 0 }, (_, index) => ({
        id: mock.repeat ? 1 : index + 1,
        available: true,
        metadata: { tags: { mbReleaseId: mock.tag || release } },
        files: [
          {
            albumId: 42,
            source: mock.source || mock.expectedSource || "readonly",
            available: true,
          },
        ],
      }));
      return Response.json({
        page,
        hasMore: page * 100 < tracks.length,
        albums: [{ id: 42, releaseGroupMbid: rg, mbid: release }],
        tracks: tracks.slice((page - 1) * 100, page * 100),
      });
    }
    if (path.endsWith("/editions"))
      return (
        mock.editions?.() || Response.json({ editions: [{ id: release }] })
      );
    if (path.endsWith("/tracks"))
      return Response.json([
        { title: "Opening", releaseMbid: mock.track || release },
      ]);
    if (path.endsWith("/batch")) return Response.json(mock.holdings || {});
    if (path.endsWith("/requests")) return Response.json(mock.requests || []);
    if (path.endsWith("/albums/request")) {
      posts.push(JSON.parse(options.body));
      if (mock.lost) throw Error("connection closed");
      return Response.json(
        { success: true, album: { id: 42 }, jobIds: ["one"] },
        { status: 201 },
      );
    }
    throw Error(path);
  };
});
afterEach(() => {
  global.fetch = original;
  rmSync(ctx.dataFolder, { recursive: true, force: true });
});

test("validates URLs and UUIDs", () => {
  assert.equal(parse(url + ", " + rg.toUpperCase())[1].id, rg);
  assert.throws(() => parse("https://example.com/release/" + release));
  assert.throws(() => parse("garbage"));
});
test("bulk, group first, exact edition wins, one request across reopens and removal", async () => {
  await add([group, release, url].join(" "));
  assert.equal(list().length, 1);
  assert.equal(posts[0].releaseMbid, release);
  assert.equal(posts[0].albumMbid, rg);
  assert.equal(one().status, "submitted");
  assert.equal(view("history").header.label, "0 completed");
  await add(rg);
  await act("check");
  await act("remove");
  await add();
  assert.equal(posts.length, 1);
});
test("bare group inferred on release 404", async () => {
  await add(rg);
  assert.equal(posts[0].albumMbid, rg);
  assert.equal(posts[0].releaseMbid, undefined);
});
test("manual request and cached metadata", async () => {
  ctx.settings.automatic = false;
  await add();
  await add(rg);
  assert.equal(one().status, "available");
  assert.equal(view().header.label, "1 active");
  assert.equal(view("entry-1").header.title, "Deep Rising");
  assert.equal(posts.length, 0);
  await act("request");
  assert.equal(posts.length, 1);
  assert.equal(reads, 1);
});
test("catalog wait, pause, resume and scheduled recovery", async () => {
  mock.editions = () => Response.json({}, { status: 404 });
  await add();
  assert.equal(one().status, "waiting");
  assert.ok(Math.abs(one().next - Date.now() - 360 * minute) < 1000);
  await act("pause");
  await plugin.scheduled(ctx);
  assert.equal(one().next, null);
  await act("resume");
  assert.equal(one().attempts, 2);
  storage((db) => db.save({ ...one(), next: 1 }));
  delete mock.editions;
  await plugin.scheduled(ctx);
  assert.equal(posts.length, 1);
});
test("503 honors shared cooldown and Retry-After", async () => {
  mock.mb = () =>
    Response.json(
      {},
      {
        status: 503,
        headers: { "X-RateLimit-Who": "global", "Retry-After": "1800" },
      },
    );
  await add();
  await act("check");
  assert.equal(reads, 1);
  assert.equal(one().status, "overload");
  assert.ok(one().next - Date.now() > 1799000);
  assert.match(one().result, /global/);
});
test("Aurral upstream 503 is not a missing release", async () => {
  mock.editions = () =>
    Response.json(
      { message: "Request to musicbrainz.org failed with status code 503" },
      { status: 502 },
    );
  await add();
  assert.equal(one().status, "overload");
});
test("no repeat after lost response, then reconcile", async () => {
  mock.lost = true;
  await add();
  assert.equal(one().status, "uncertain");
  await act("check");
  assert.equal(one().status, "uncertain");
  mock.requests = [{ albumMbid: rg, status: "processing" }];
  await act("check");
  assert.equal(one().status, "requested");
  assert.equal(posts.length, 1);
});
test("simultaneous calls serialize", async () => {
  await Promise.all([add(), add()]);
  assert.equal(posts.length, 1);
});
test("track edition mismatch holds", async () => {
  mock.track = rg;
  await add();
  assert.equal(one().status, "edition");
  assert.equal(posts.length, 0);
});
test("owned and existing request both suppress submission", async () => {
  mock.holdings = {
    [rg]: {
      libraryAlbumId: "42",
      trackCount: 10,
      trackFileCount: 10,
      trackListComplete: true,
    },
  };
  mock.main = 10;
  await add();
  assert.equal(one().status, "owned");
  await act("remove");
  mock.holdings = {};
  mock.requests = [{ albumMbid: rg, status: "pending" }];
  await add();
  assert.equal(one().status, "requested");
  assert.equal(posts.length, 0);
});
test("native history without MBID holds ambiguous match", async () => {
  mock.requests = [
    {
      kind: "album_requested",
      albumName: "Deep Rising",
      status: "completed",
      href: "/artist/89ad4ac3-39f7-470e-963a-56509c546377",
    },
  ];
  await add();
  assert.equal(one().status, "review");
  assert.equal(posts.length, 0);
});
test("admin only", async () => {
  ctx.user.role = "user";
  await add();
  assert.equal(view(), null);
  assert.equal(list().length, 0);
});
test("receipt survives hidden history and re-add", async () => {
  ctx.settings.retain = false;
  await add();
  assert.equal(list().length, 1);
  holdings(2, 2, 2);
  await act("check");
  assert.equal(list().length, 0);
  await add(group);
  assert.equal(posts.length, 1);
  assert.equal(list().length, 0);
});
test("unlisted pressing requires an exact track match", async () => {
  mock.editions = () => Response.json({ editions: [{ id: rg }] });
  await add();
  assert.equal(posts[0].releaseMbid, release);
});
test("disabled exact preference delegates edition choice", async () => {
  ctx.settings.exact = false;
  mock.track = rg;
  await add();
  assert.equal(posts[0].releaseMbid, undefined);
});
test("crash after writing intent never replays it", async () => {
  ctx.settings.automatic = false;
  await add();
  storage((db) => db.record(rg, { status: "uncertain", time: Date.now() }));
  ctx.settings.automatic = true;
  await act("check");
  assert.equal(one().status, "uncertain");
  assert.equal(posts.length, 0);
});
function holdings(total, have, main) {
  mock.main = main;
  mock.holdings = {
    [rg]: {
      libraryAlbumId: "42",
      trackCount: total,
      trackFileCount: have,
      trackListComplete: true,
      monitored: true,
    },
  };
}
test("partial holdings keep polling even when catalog is missing", async () => {
  holdings(10, 1, 0);
  mock.editions = () => Response.json({ editions: [] });
  await add();
  assert.equal(one().status, "partial");
  assert.ok(one().next > Date.now());
  assert.equal(posts.length, 0);
});

async function due() {
  storage((db) => db.save({ ...db.list()[0], next: 1 }));
  await plugin.scheduled(ctx);
}
test("submission stays active until every Main track is present", async () => {
  await add();
  holdings(3, 1, 0);
  await due();
  assert.equal(one().status, "partial");
  holdings(3, 3, 2);
  await due();
  assert.equal(one().status, "importing");
  assert.match(one().progress, /2\/3 in Main/);
  assert.equal(view().header.label, "1 active");
  mock.main = 3;
  await due();
  assert.equal(view("history").header.label, "1 completed");
  assert.equal(one().next, null);
  assert.equal(posts.length, 1);
});
test("other release in same group cannot satisfy or trigger an exact request", async () => {
  holdings(6, 6, 6);
  mock.edition = rg;
  await add();
  assert.equal(one().status, "mismatch");
  assert.match(one().result, /Test edition/);
  assert.equal(view("history").header.label, "0 completed");
  mock.holdings = {};
  await due();
  assert.equal(posts.length, 0);
});
test("wrong file tags, duplicate rows, staging and incomplete tracklists never complete", async () => {
  holdings(2, 2, 2);
  mock.tag = rg;
  await add();
  assert.equal(one().status, "importing");
  delete mock.tag;
  for (const [prop, value] of [
    ["repeat", true],
    ["source", "aurral"],
    ["scanning", true],
  ]) {
    mock[prop] = value;
    await due();
    delete mock[prop];
    assert.equal(one().status, "importing");
  }
  mock.holdings[rg].trackListComplete = false;
  await due();
  assert.equal(one().status, "importing");
});
test("ambiguous Main folders fail closed, even after submission", async () => {
  await add();
  holdings(2, 2, 2);
  mock.folders = [
    { path: "/main", readable: true },
    { path: "/other", readable: true },
  ];
  await due();
  assert.equal(one().status, "review");
  delete mock.folders;
  ctx.settings.mainFolder = "/other";
  await due();
  assert.equal(one().status, "review");
  assert.equal(posts.length, 1);
});
test("managed-only installation needs no external library", async () => {
  mock.folders = [];
  mock.expectedSource = "aurral";
  await add();
  holdings(3, 2, 2);
  await due();
  assert.equal(one().status, "partial");
  assert.equal(one().progress, "2/3 in Aurral");
  holdings(3, 3, 3);
  await due();
  assert.equal(one().status, "managed");
  assert.equal(view("entry-1").header.label, "Owned in Aurral");
  assert.equal(view("history").header.label, "1 completed");
  assert.equal(posts.length, 1);
});
test("explicit managed mode ignores external folders and rejects external-only files", async () => {
  ctx.settings = { completion: "aurral", mainFolder: "/main" };
  mock.expectedSource = "aurral";
  mock.source = "readonly";
  holdings(2, 2, 2);
  await add();
  assert.equal(one().status, "verifying");
  assert.equal(view("history").header.label, "0 completed");
  mock.source = "aurral";
  await due();
  assert.equal(one().status, "managed");
  assert.equal(mock.folderCalls, undefined);
  assert.equal(posts.length, 0);
});
test("external mode and pinned path never fall back to managed downloads", async () => {
  mock.folders = [];
  holdings(3, 3, 3);
  ctx.settings = { completion: "readonly" };
  await add();
  assert.equal(one().status, "review");
  ctx.settings = { mainFolder: "/main" };
  await act("check");
  assert.equal(one().status, "review");
  assert.equal(posts.length, 0);
});
test("changing libraries rechecks completed rows without re-requesting", async () => {
  ctx.settings = { completion: "aurral" };
  mock.expectedSource = "aurral";
  holdings(3, 3, 3);
  await add();
  assert.equal(one().status, "managed");
  ctx.settings = { completion: "readonly" };
  mock.expectedSource = "readonly";
  mock.main = 0;
  await plugin.scheduled(ctx);
  assert.equal(one().status, "importing");
  mock.main = 3;
  await due();
  assert.equal(one().status, "owned");
  assert.equal(posts.length, 0);
});
test("Main pagination and tracking continue during MusicBrainz cooldown", async () => {
  await add();
  holdings(101, 101, 101);
  storage((db) => db.set("cooldown", Date.now() + 600000));
  await due();
  assert.equal(one().status, "owned");
});
test("v1 migration rechecks old history without replaying missing requests", async () => {
  storage((db) => {
    for (const status of ["owned", "requested", "submitted"]) {
      const row = db.add(status, "unknown");
      db.save({ ...row, rg: status, status, next: null });
    }
  });
  const legacy = new DatabaseSync(join(ctx.dataFolder, "wishlist.sqlite"));
  legacy.exec("PRAGMA user_version=1");
  legacy.close();
  assert.equal(view().header.label, "3 active");
  await plugin.scheduled(ctx);
  assert.ok(list().every((e) => e.status === "tracking" && e.next));
  assert.equal(posts.length, 0);
});
