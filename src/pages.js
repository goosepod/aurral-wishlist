import { open, done } from "./store.js";
import { labels } from "./engine.js";

const date = (t) =>
  t ? new Date(+t).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "—";
const art = (e) =>
  e.rg
    ? "https://coverartarchive.org/" +
      (e.release ? "release/" + e.release : "release-group/" + e.rg) +
      "/front-250"
    : null;
const byline = (e) =>
  [e.artist, e.year].filter(Boolean).join(" · ") || "Resolving metadata";
const title = (e) => (e.title || e.source).slice(0, 190);
const action = (id, label, e) => ({
  id,
  label,
  ...(e && { payload: { entry: e.id } }),
});
const link = (page, title) => ({
  id: page,
  title,
  destination: { type: "page", page },
});
function controls(e) {
  if (done.includes(e.status)) return [];
  if (e.status === "paused") return [action("resume", "Resume", e)];
  return [action("check", "Check now", e), action("pause", "Pause", e)];
}
function details(db, e) {
  const receipt = e.rg && db.receipt(e.rg);
  const actions = controls(e);
  if (e.status === "available")
    actions.push(action("request", "Request album", e));
  if (e.status === "uncertain")
    actions.push(action("resolve", "Review hold", e));
  const facts = [
    ["Status", labels[e.status]],
    ["Last result", e.result],
    ["Track progress", e.progress],
    [
      "Completion library",
      e.completionSource === "aurral"
        ? "Aurral"
        : e.completionSource === "readonly"
          ? "Main"
          : null,
    ],
    ["Conflicting release", e.conflict],
    ["Original ID", e.source],
    ["Release MBID", e.release || "No specific edition"],
    ["Release group MBID", e.rg || "Pending"],
    ["Date added", date(e.added)],
    ["Attempts", String(e.attempts)],
    ["Last check", date(e.last)],
    [
      "Next check",
      date(
        e.next && Math.max(e.next, e.tracking ? 0 : +db.get("cooldown") || 0),
      ),
    ],
    [
      "Native request",
      receipt
        ? labels[receipt.status] + " · " + date(receipt.time)
        : e.status === "requested"
          ? "Existing request"
          : "None submitted by Wishlist",
    ],
    ["Album ID", receipt?.album],
    ["Request group", receipt?.group],
    ["Job IDs", receipt?.jobs?.join(", ")],
    [
      "Additional IDs",
      e.aliases
        ?.filter((id) => ![e.source, e.rg, e.release].includes(id))
        .join(", "),
    ],
  ];
  const links = [
    {
      ...link("home", "Back to Wishlist"),
      actions: [action("remove", "Remove", e)],
    },
  ];
  for (const [kind, id] of [
    ["release", e.release],
    ["release-group", e.rg],
  ]) {
    if (id)
      links.push({
        id: kind,
        title: "MusicBrainz " + kind,
        destination: {
          type: "url",
          url: "https://musicbrainz.org/" + kind + "/" + id,
        },
      });
  }
  return {
    header: {
      title: title(e),
      label: labels[e.status],
      detail: byline(e).slice(0, 380),
      artworkUrl: art(e),
      actions,
    },
    sections: [
      {
        type: "text",
        title: "Entry details",
        items: facts
          .filter(([, v]) => v)
          .map(([label, v]) => ({ label, value: String(v).slice(0, 490) })),
      },
      { type: "links", items: links },
      {
        type: "text",
        title: "Recent activity",
        items: db.history(e.id).map((r) => ({
          label: date(r.time),
          value: r.message.slice(0, 490),
        })),
      },
    ],
  };
}
export function page(input) {
  if (input.user?.role !== "admin") return null;
  const db = open(input.dataFolder);
  try {
    const key = input.page;
    if (/^entry-\d+$/.test(key)) {
      const e = db.find("id", Number(key.slice(6)));
      return e ? details(db, e) : null;
    }
    const match = /^(history|home)(?:-(\d+))?$/.exec(key);
    if (!match) return null;
    const history = match[1] === "history";
    const offset = Number(match[2] || 0);
    const all = db.list();
    const entries = all.filter((e) => done.includes(e.status) === history);
    const sections = [];
    const nav = [
      history
        ? link("home", "Active wishlist")
        : link(
            "history",
            "Completed history · " + (all.length - entries.length),
          ),
    ];
    if (offset)
      nav.push(link(match[1] + "-" + Math.max(0, offset - 24), "Previous"));
    if (offset + 24 < entries.length)
      nav.push(link(match[1] + "-" + (offset + 24), "Next"));
    const cooldown = +db.get("cooldown");
    if (cooldown > Date.now())
      sections.push({
        type: "text",
        title: "Service cooldown",
        body:
          "Metadata checks resume after " +
          date(cooldown) +
          ". Local library checks continue.",
      });
    if (!history)
      sections.push({
        type: "form",
        id: "add",
        actionId: "add",
        submitLabel: "Add to Wishlist",
        fields: [
          {
            key: "identifiers",
            label: "MusicBrainz release or release group",
            type: "text",
            required: true,
            maxLength: 2000,
            placeholder: "Paste IDs or URLs separated by spaces or commas",
          },
        ],
      });
    sections.push({ type: "links", items: nav });
    if (entries.length)
      sections.push({
        type: "cards",
        title: history ? "Completed" : "On your wishlist",
        items: entries.slice(offset, offset + 24).map((e) => ({
          ...link("entry-" + e.id, title(e)),
          label: labels[e.status],
          detail: byline(e).slice(0, 290),
          meta: (
            e.progress || labels[e.status] + " · " + e.attempts + " checks"
          ).slice(0, 110),
          artworkUrl: art(e),
          actions: controls(e),
        })),
      });
    else
      sections.push({
        type: "text",
        body: history
          ? "No completed entries yet."
          : "Add a release above to start tracking it.",
      });
    return {
      header: {
        title: history ? "Wishlist history" : "Wishlist",
        label: entries.length + (history ? " completed" : " active"),
        detail:
          "Completion: " +
          ({ aurral: "Aurral", readonly: "External Main" }[
            input.settings?.completion
          ] || "Automatic") +
          " · Automatic requests " +
          (input.settings?.automatic === false ? "off" : "on") +
          " · Last scheduler run " +
          date(db.get("tick")),
        actions: history ? [] : [action("due", "Check due entries")],
      },
      sections,
    };
  } finally {
    db.close();
  }
}
