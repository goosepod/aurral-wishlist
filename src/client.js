import { setTimeout as sleep } from "node:timers/promises";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function parse(text) {
  const items = String(text || "")
    .trim()
    .split(/[\s,;]+/)
    .map((s) => {
      const url =
        /^https?:\/\/(?:www\.)?musicbrainz\.org\/(release|release-group)\/([\da-f-]+)\/?(?:[?#].*)?$/i.exec(
          s,
        );
      const id = (url?.[2] || s).toLowerCase();
      return uuid.test(id)
        ? { id, kind: url?.[1].toLowerCase() || "unknown" }
        : null;
    });
  if (items.some((i) => !i) || items.length > 100)
    throw Error(
      "Enter 1–100 valid MusicBrainz release or release group IDs or URLs.",
    );
  return items;
}

export class Problem extends Error {
  constructor(message, state = "error", delay = 0) {
    super(message);
    this.state = state;
    this.delay = delay;
  }
}
async function json(url, headers, body) {
  const direct = !headers["X-Api-Key"];
  const name = direct ? "MusicBrainz" : "Aurral " + new URL(url).pathname;
  let r, data;
  try {
    r = await fetch(url, {
      headers,
      method: body ? "POST" : "GET",
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    data = await r.json().catch(() => null);
  } catch {
    throw new Problem(name + " connection failed or timed out");
  }
  if (!r.ok) {
    const retry = r.headers.get("retry-after");
    const delay = retry
      ? Number.isFinite(+retry)
        ? +retry * 1000
        : Date.parse(retry) - Date.now()
      : 0;
    const who = r.headers.get("x-ratelimit-who");
    const upstream = /musicbrainz\.org.*(?:503|429)/i.test(data?.message);
    const state =
      [429, 503].includes(r.status) || upstream
        ? "overload"
        : [401, 403].includes(r.status)
          ? "auth"
          : r.status === 404
            ? "missing"
            : "error";
    const msg =
      name +
      " HTTP " +
      r.status +
      (upstream ? " · MusicBrainz unavailable" : "") +
      (["global", "search-shed"].includes(who) ? " · " + who : "");
    throw new Problem(msg, state, Math.max(0, delay || 0));
  }
  if (!data) throw new Problem(name + " returned invalid JSON");
  return data;
}
export function client(db, api, settings = {}) {
  async function lookup(kind, id) {
    const wait = Number(db.get("mbNext")) - Date.now();
    if (wait > 0) await sleep(Math.min(wait, 1500));
    db.write(() => db.set("mbNext", Date.now() + 1200));
    const inc =
      kind === "release" ? "artist-credits+release-groups" : "artist-credits";
    return json(
      "https://musicbrainz.org/ws/2/" +
        kind +
        "/" +
        id +
        "?inc=" +
        inc +
        "&fmt=json",
      {
        "User-Agent":
          "AurralWishlist/0.2.0 (https://github.com/goosepod/aurral-wishlist)",
      },
    );
  }
  async function metadata(e) {
    let m;
    try {
      m = await lookup(
        e.kind === "release-group" ? "release-group" : "release",
        e.source,
      );
    } catch (err) {
      if (err.state !== "missing" || e.kind !== "unknown") throw err;
      m = await lookup("release-group", e.source);
    }
    const rg = m["release-group"]?.id || m.id;
    const artist = m["artist-credit"]?.[0]?.artist;
    if (
      !uuid.test(rg) ||
      !uuid.test(m.id) ||
      !uuid.test(artist?.id) ||
      !artist.name ||
      !m.title
    )
      throw new Problem("Incomplete MusicBrainz metadata");
    return {
      rg,
      release: m["release-group"] ? m.id : null,
      title: m.title,
      artist: artist.name,
      artistId: artist.id,
      year: (m.date || m["first-release-date"] || "").slice(0, 4),
    };
  }
  async function local(path, body) {
    if (!api?.key || !/^http:\/\/127\.0\.0\.1:\d+\/api\/?$/.test(api.url))
      throw new Problem("Enable local Aurral API access", "auth");
    return json(
      api.url.replace(/\/$/, "") + path,
      { "X-Api-Key": api.key, "Content-Type": "application/json" },
      body,
    );
  }
  async function countMain(album, e, release) {
    const config = await local("/library/files/read-only-folders");
    const folders = config.folders;
    const root = String(settings.mainFolder || "")
      .trim()
      .replace(/\/+$/, "");
    if (
      !Array.isArray(folders) ||
      folders.length !== 1 ||
      !folders[0].path ||
      folders[0].readable !== true ||
      folders[0].insideLibraryFolder === true ||
      (root && folders[0].path !== root)
    )
      throw new Problem(
        "Cannot verify Main · check the sole read-only library folder",
        "review",
      );
    if (config.scanning) return null;
    const id = String(album.libraryAlbumId);
    const tracks = new Set();
    for (let page = 1; page <= Math.ceil(album.trackCount / 100) + 1; page++) {
      const data = await local(
        "/library?kind=tracks&pageSize=100&compact=true&source=readonly&availableOnly=true&albumId=" +
          id +
          "&page=" +
          page,
      );
      if (
        data.page !== page ||
        typeof data.hasMore !== "boolean" ||
        !Array.isArray(data.tracks) ||
        !Array.isArray(data.albums)
      )
        throw new Problem("Invalid Main library response");
      const main = data.albums.find((a) => String(a.id) === id);
      if (
        main &&
        main.releaseGroupMbid === e.rg &&
        (!release || main.mbid === release)
      ) {
        for (const track of data.tracks) {
          const tags = track.metadata?.tags;
          if (
            !track.id ||
            !track.available ||
            !track.files?.some(
              (f) =>
                String(f.albumId) === id &&
                f.source === "readonly" &&
                f.available === true,
            )
          )
            continue;
          if (tags?.mbReleaseGroupId && tags.mbReleaseGroupId !== e.rg)
            continue;
          if (release && tags?.mbReleaseId && tags.mbReleaseId !== release)
            continue;
          tracks.add(String(track.id));
        }
      }
      if (!data.hasMore) return tracks.size;
    }
    throw new Problem("Unexpected Main track pagination");
  }
  async function duplicate(e) {
    delete e.progress;
    delete e.conflict;
    const mbids = [e.rg, e.release].filter(Boolean);
    const holdings = await local("/library/albums/lookup/batch", { mbids });
    if (typeof holdings !== "object" || Array.isArray(holdings))
      throw new Problem("Invalid library lookup");
    const album = holdings[e.release] || holdings[e.rg];
    if (album) {
      const id = String(album.libraryAlbumId);
      if (!/^\d+$/.test(id))
        throw new Problem("Cannot verify indexed album", "review");
      const detail = await local("/library/albums/" + id);
      const release = settings.exact === false ? null : e.release;
      if (
        String(detail.id) !== id ||
        detail.releaseGroupMbid !== e.rg ||
        (release && detail.mbid !== release)
      ) {
        e.conflict =
          (detail.albumName || "Unknown album").slice(0, 150) +
          " · " +
          (detail.mbid || "unverified edition");
        return "mismatch";
      }
      const total = album.trackCount;
      const have = album.trackFileCount;
      if (
        Number.isSafeInteger(total) &&
        total > 0 &&
        Number.isSafeInteger(have) &&
        have > 0
      ) {
        const main = await countMain(album, e, release);
        e.progress =
          have +
          "/" +
          total +
          " available · " +
          (main === null ? "Main scanning" : main + "/" + total + " in Main");
        if (
          album.trackListComplete === true &&
          main === total &&
          have === total
        )
          return "owned";
        if (have < total) return "partial";
        return "importing";
      }
      if (album.monitored) return "requested";
    }
    const requests = await local("/requests?refresh=1");
    if (!Array.isArray(requests)) throw new Problem("Invalid request history");
    if (
      requests.some(
        (r) =>
          (mbids.includes(r.albumMbid) ||
            (album?.libraryAlbumId &&
              String(album.libraryAlbumId) ===
                String(r.libraryAlbumId || r.albumId))) &&
          (r.kind === "album_requested" ||
            r.inQueue ||
            [
              "pending",
              "processing",
              "blocked",
              "queued",
              "downloading",
            ].includes(r.status)) &&
          !["failed", "cancelled", "canceled", "unchanged"].includes(r.status),
      )
    )
      return "requested";
    if (album)
      throw new Problem(
        "Partial or unmonitored library match · review in Aurral",
        "review",
      );
    // Some album history rows only expose an artist link and album title.
    // Avoid silently conflating two albums with the same name.
    if (
      requests.some(
        (r) =>
          !r.albumMbid &&
          r.kind === "album_requested" &&
          !["failed", "cancelled", "canceled"].includes(r.status) &&
          r.href === "/artist/" + e.artistId &&
          r.albumName?.trim().toLowerCase() === e.title.trim().toLowerCase(),
      )
    )
      throw new Problem(
        "Possible prior album request · review in Aurral",
        "review",
      );
    return null;
  }
  async function available(e, release) {
    const base = "/artists/release-group/" + e.rg;
    const { editions } = await local(base + "/editions");
    if (!Array.isArray(editions))
      throw new Problem("Invalid editions response");
    if (!editions.length) return release ? "edition" : "waiting";
    // Aurral groups pressings with identical tracklists. An unlisted pressing
    // must be positively identified by the tracks endpoint before requesting.
    const listed = editions.find((i) => i.id === release);
    const tracks = await local(
      base + "/tracks" + (release ? "?release=" + release : ""),
    );
    if (!Array.isArray(tracks)) throw new Problem("Invalid track response");
    if (
      release &&
      tracks.some((t) => t.releaseMbid && t.releaseMbid !== release)
    )
      return "edition";
    if (
      release &&
      !listed &&
      (!tracks.length || tracks.some((t) => t.releaseMbid !== release))
    )
      return "edition";
    if (listed?.trackCount && tracks.length !== listed.trackCount)
      return "edition";
    return tracks.length && tracks.every((t) => t?.title || t?.name)
      ? "available"
      : "waiting";
  }
  async function request(e, release) {
    const r = await local("/library/albums/request", {
      albumMbid: e.rg,
      albumName: e.title,
      artistMbid: e.artistId,
      artistName: e.artist,
      ...(release ? { releaseMbid: release } : {}),
    });
    if (r.success !== true || !Array.isArray(r.jobIds))
      throw new Problem("Unrecognized request response");
    return {
      status: "submitted",
      time: Date.now(),
      album: r.album?.id,
      group: r.requestGroupId,
      jobs: r.jobIds,
    };
  }
  return { metadata, duplicate, available, request };
}
