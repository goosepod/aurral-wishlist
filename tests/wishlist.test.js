import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.js";
import { open, minute } from "../src/store.js";
import { parse } from "../src/client.js";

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
  assert.equal(view("history").header.label, "1 completed");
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
    [rg]: { trackCount: 10, trackFileCount: 10, trackListComplete: true },
  };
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
test("partial holdings suspend acquisition even when catalog is missing", async () => {
  mock.holdings = {
    [rg]: { trackCount: 10, trackFileCount: 1, trackListComplete: true },
  };
  mock.editions = () => Response.json({ editions: [] });
  await add();
  assert.equal(one().status, "review");
  assert.equal(one().next, null);
});
