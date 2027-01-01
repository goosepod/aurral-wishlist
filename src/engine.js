import { done, minute, open } from "./store.js";
import { client, parse } from "./client.js";

export const labels = {
  pending: "Queued",
  waiting: "Awaiting indexing",
  edition: "Awaiting edition",
  paused: "Paused",
  available: "Available",
  submitted: "Request submitted",
  owned: "Owned in Main",
  managed: "Owned in Aurral",
  verifying: "Awaiting Aurral files",
  partial: "Partially downloaded",
  importing: "Awaiting Main import",
  mismatch: "Edition mismatch",
  tracking: "Awaiting library update",
  requested: "Already requested",
  error: "Metadata or network error",
  overload: "Service overloaded",
  auth: "API access required",
  invalid: "Unknown identifier",
  review: "Review library match",
  uncertain: "Submission uncertain",
  checking: "Checking",
};

const answer = (message) => ({ message, refresh: "page" });
const terminal = (e) => done.includes(e.status);
const aliases = (e) =>
  [e.source, e.rg, e.release, ...(e.aliases || [])].filter(Boolean);

async function check(db, api, e, settings, manual, resolveOnly = false) {
  const interval =
    Math.max(0.25, Math.min(8760, Number(settings.hours) || 6)) * 60 * minute;
  const write = (fn) => db.write(fn);
  const log = (msg) => write(() => db.event(e, msg));
  function observe(status, receipt) {
    e.tracking = true;
    if (status === "mismatch")
      return finish(
        status,
        "Different library release · " + e.conflict + " · no request sent",
        interval,
      );
    if (status === "requested" && receipt?.status === "submitted")
      status = "submitted";
    return finish(status, e.progress || labels[status], 15 * minute);
  }
  function finish(status, msg = labels[status], delay = interval) {
    e.status = status;
    e.next = delay && !terminal(e) ? Date.now() + delay : null;
    e.failures = 0;
    log(msg);
  }
  if (e.status !== "checking" || e.next <= Date.now()) {
    e.last = Date.now();
    e.attempts++;
    e.status = "checking";
    e.next = e.last + 3 * minute;
    log("Check " + e.attempts + " started");
  }
  try {
    if (!e.rg) {
      const meta = await api.metadata(e);
      const other = db.find("rg", meta.rg);
      if (other) {
        write(() => {
          other.aliases = [...new Set([...aliases(other), e.source])];
          if (
            meta.release &&
            !other.release &&
            !terminal(other) &&
            !other.tracking &&
            !db.receipt(other.rg)
          ) {
            Object.assign(other, meta);
            if (other.status !== "paused") other.next = Date.now();
          }
          db.event(
            other,
            "Merged duplicate " +
              e.source +
              (meta.release && other.release !== meta.release
                ? " · kept original edition"
                : ""),
          );
          e.result = "Already on Wishlist · merged with entry " + other.id;
          db.remove(e.id);
        });
        return;
      }
      Object.assign(e, meta);
      log("MusicBrainz resolved " + e.title.slice(0, 200) + " · " + e.rg);
      if (resolveOnly) return;
    }
    const receipt = db.receipt(e.rg);
    const existing = await api.duplicate(e);
    if (existing) return observe(existing, receipt);
    if (receipt?.status === "submitted") return observe("submitted", receipt);
    if (receipt) {
      return finish(
        "uncertain",
        "Check Aurral before clearing the submission hold",
        0,
      );
    }
    if (e.tracking) return observe("tracking");
    const release = settings.exact === false ? null : e.release;
    const available = await api.available(e, release);
    if (available !== "available")
      return finish(
        available,
        available === "edition"
          ? "Aurral has no verified tracklist for this edition"
          : "Aurral has no usable tracklist",
      );
    log("Catalog and tracks available");
    if (settings.automatic === false && !manual) return finish("available");
    const duplicate = await api.duplicate(e);
    if (duplicate) return observe(duplicate);
    // Commit the intent before any network write. Never replay an unresolved intent.
    write(() => {
      if (db.receipt(e.rg)) throw Error("Submission already recorded");
      db.record(e.rg, { status: "uncertain", time: Date.now(), release });
      e.status = "uncertain";
      db.event(e, "Sending native album request");
    });
    const result = await api.request(e, release);
    write(() => {
      db.record(e.rg, { ...result, release });
      e.status = "submitted";
      e.tracking = true;
      e.next = Date.now() + 15 * minute;
      db.event(e, "Aurral accepted · " + result.jobs.length + " jobs");
    });
  } catch (err) {
    const intent = e.rg && db.receipt(e.rg);
    if (intent?.status === "uncertain")
      return finish("uncertain", "Submission hold · " + err.message, interval);
    if (err.state === "missing") {
      if (!e.rg)
        return finish(
          "invalid",
          "MusicBrainz returned 404 · check identifier",
          interval,
        );
      if (err.message.includes("/editions")) return finish("waiting");
    }
    e.status = err.state === "missing" ? "error" : err.state || "error";
    e.failures = (e.failures || 0) + 1;
    const delay =
      Math.max(
        err.delay || 0,
        Math.min(360, 15 * 2 ** (e.failures - 1)) * minute,
      ) + Math.floor(Math.random() * minute);
    e.next =
      ["auth", "review"].includes(e.status) && !e.tracking
        ? null
        : Date.now() + delay;
    write(() => {
      if (e.status === "overload" || err.delay) db.set("cooldown", e.next);
      db.event(
        e,
        err.state
          ? err.message
          : "Unexpected processing failure · check plugin compatibility",
      );
    });
  }
}

export async function run(input, action = "scheduled") {
  if (action !== "scheduled" && input.user?.role !== "admin")
    return answer("Administrator access required");
  const db = open(input.dataFolder);
  try {
    if (!db.claim()) return answer("Wishlist is busy. Try again shortly.");
    const settings = input.settings || {};
    const api = client(db, input.api, settings);
    const started = Date.now();
    // Reconcile prior matches on a settings change, without reopening acquisition.
    const target = JSON.stringify([
      settings.completion || "auto",
      settings.mainFolder || "",
    ]);
    if (db.get("completionTarget") !== target)
      db.write(() => {
        for (const entry of db.list()) {
          if (
            !entry.tracking ||
            entry.status === "paused" ||
            entry.status === "uncertain"
          )
            continue;
          if (
            !db.get("completionTarget") &&
            settings.completion !== "aurral" &&
            settings.mainFolder
          )
            continue;
          entry.status = "tracking";
          entry.next = started;
          delete entry.progress;
          delete entry.completionSource;
          db.event(entry, "Rechecking the selected library");
        }
        db.set("completionTarget", target);
      });
    let queue = [],
      summary = "";
    if (action === "add") {
      let batch;
      try {
        batch = parse(input.values?.identifiers);
      } catch (err) {
        return answer(err.message);
      }
      db.write(() => {
        const seen = new Set(db.list().flatMap(aliases));
        for (const { id, kind } of batch) {
          if (seen.has(id)) continue;
          seen.add(id);
          queue.push(db.add(id, kind));
        }
      });
      summary = batch.length - queue.length + " known IDs skipped. ";
    } else if (["scheduled", "due"].includes(action)) {
      queue = db
        .list()
        .filter((e) => e.next && e.next <= started)
        .sort((a, b) => a.next - b.next);
      if (action === "scheduled") db.write(() => db.set("tick", started));
    } else {
      const id = Number(
        input.payload?.entry || input.page?.replace(/^entry-/, ""),
      );
      const e = Number.isSafeInteger(id) && db.find("id", id);
      if (!e) return answer("Entry no longer exists");
      if (action === "remove") {
        db.write(() => db.remove(id));
        return {
          message: "Entry removed",
          destination: { type: "page", page: "home" },
        };
      }
      if (terminal(e)) return answer(labels[e.status]);
      if (action === "resolve") {
        if (
          e.status !== "uncertain" ||
          db.receipt(e.rg)?.status !== "uncertain"
        )
          return answer("No unresolved submission");
        if (Date.now() - db.receipt(e.rg).time < 3 * minute)
          return answer("Wait three minutes before reviewing this submission");
        try {
          if (await api.duplicate(e))
            return answer("Existing match found. Use Check now.");
        } catch {
          return answer("Unable to rule out an existing request");
        }
        db.write(() => {
          db.clear(e.rg);
          e.tracking = false;
          e.status = "paused";
          e.next = null;
          db.event(e, "Admin cleared hold · resume when ready");
        });
        return answer(e.result);
      }
      if (action === "pause") {
        db.write(() => {
          e.status = "paused";
          e.next = null;
          db.event(e, "Paused");
        });
        return answer("Paused");
      }
      if (e.status === "paused" && action !== "resume")
        return answer("Resume before checking");
      if (action === "request" && e.status !== "available")
        return answer("Check availability first");
      if (action === "resume")
        db.write(() => {
          e.status = "pending";
          e.next = Date.now();
          db.event(e, "Resumed");
        });
      queue = [e];
    }
    // Resolve the batch before deciding which edition to submit.
    if (queue.length > 1) {
      for (const e of queue) {
        if (
          Date.now() - started > 8 * minute ||
          +db.get("cooldown") > Date.now()
        )
          break;
        if (!e.rg) await check(db, api, e, settings, false, true);
      }
      const merged = queue.filter((e) => !db.find("id", e.id)).length;
      if (merged) summary += merged + " duplicate IDs merged. ";
      queue = queue.map((e) => db.find("id", e.id)).filter((e) => e?.rg);
    }
    let count = 0;
    for (const e of queue) {
      if (+db.get("cooldown") > Date.now() && !e.tracking) {
        if (queue.length === 1)
          return answer(
            summary +
              "Service cooldown active. Pending entries will retry automatically.",
          );
        continue;
      }
      if (Date.now() - started > 8 * minute) break;
      await check(db, api, e, settings, action === "request");
      if (terminal(e) && settings.retain === false)
        db.write(() => db.remove(e.id));
      count++;
    }
    return answer(
      summary +
        (queue.length === 1
          ? queue[0].result
          : count + " checked · remaining work runs on schedule"),
    );
  } finally {
    db.close();
  }
}
