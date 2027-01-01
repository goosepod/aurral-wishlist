import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";

export const minute = 60000;
export const done = ["owned", "managed"];

export function open(folder) {
  const path = join(folder, "wishlist.sqlite");
  const db = new DatabaseSync(path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS entries(
      id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT UNIQUE, rg TEXT UNIQUE, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts(rg TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, entry INTEGER, time INTEGER, message TEXT);
    CREATE INDEX IF NOT EXISTS by_entry ON events(entry,id);
    CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, value TEXT);
  `);
  if (db.prepare("PRAGMA user_version").get().user_version > 2)
    throw Error("Newer Wishlist schema");
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const get = (key) =>
    db.prepare("SELECT value FROM state WHERE key=?").get(key)?.value;
  const set = (k, v) =>
    run("INSERT OR REPLACE INTO state VALUES(?,?)", k, String(v));
  const unpack = (r) => r && { ...JSON.parse(r.data), id: r.id };
  const find = (column, id) =>
    unpack(db.prepare("SELECT * FROM entries WHERE " + column + "=?").get(id));
  const save = (e) =>
    run(
      "UPDATE entries SET data=?, rg=? WHERE id=?",
      JSON.stringify(e),
      e.rg || null,
      e.id,
    );
  function event(e, msg) {
    e.result = msg;
    save(e);
    run(
      "INSERT INTO events(entry,time,message) VALUES(?,?,?)",
      e.id,
      Date.now(),
      msg,
    );
    run(
      "DELETE FROM events WHERE entry=? AND id <= (SELECT id FROM events WHERE entry=? ORDER BY id DESC LIMIT 1 OFFSET 100)",
      e.id,
      e.id,
    );
    console.info("#" + e.id, msg);
  }
  const token = randomUUID();
  // v1 stopped polling at submission and counted files from all sources.
  // Re-open those rows for observation only, including receipt-less matches.
  if (db.prepare("PRAGMA user_version").get().user_version < 2)
    transaction(() => {
      if (db.prepare("PRAGMA user_version").get().user_version >= 2) return;
      for (const row of db.prepare("SELECT * FROM entries").all()) {
        const e = unpack(row);
        if (!["owned", "requested", "submitted"].includes(e.status)) continue;
        e.tracking = true;
        e.status = "tracking";
        e.next = Date.now();
        event(e, "Checking prior entry against the selected library");
      }
      db.exec("PRAGMA user_version=2");
    });
  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  function claim() {
    return transaction(() => {
      if (+get("expires") > Date.now()) return false;
      set("lock", token);
      renew();
      return true;
    });
  }
  function renew() {
    set("expires", Date.now() + 3 * minute);
  }
  function write(fn) {
    return transaction(() => {
      if (get("lock") !== token) throw Error("Lease expired");
      renew();
      return fn();
    });
  }
  return {
    get,
    set,
    find,
    save,
    event,
    claim,
    write,
    close() {
      transaction(() => {
        if (get("lock") === token) set("expires", 0);
      });
      db.close();
    },
    list: () =>
      db.prepare("SELECT * FROM entries ORDER BY id DESC").all().map(unpack),
    history: (id) =>
      db
        .prepare(
          "SELECT time,message FROM events WHERE entry=? ORDER BY id DESC LIMIT 20",
        )
        .all(id),
    add(source, kind) {
      const e = {
        source,
        kind,
        status: "pending",
        added: Date.now(),
        next: Date.now(),
        attempts: 0,
      };
      e.id = run(
        "INSERT INTO entries(source,data) VALUES(?,?)",
        source,
        "{}",
      ).lastInsertRowid;
      event(e, "Added to Wishlist");
      return e;
    },
    remove(id) {
      run("DELETE FROM entries WHERE id=?", id);
      run("DELETE FROM events WHERE entry=?", id);
    },
    receipt: (rg) =>
      JSON.parse(
        db.prepare("SELECT data FROM receipts WHERE rg=?").get(rg)?.data ||
          "null",
      ),
    record: (rg, value) =>
      run(
        "INSERT OR REPLACE INTO receipts VALUES(?,?)",
        rg,
        JSON.stringify(value),
      ),
    clear: (rg) => run("DELETE FROM receipts WHERE rg=?", rg),
  };
}
