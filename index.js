import { run } from "./src/engine.js";
import { page } from "./src/pages.js";
import { open } from "./src/store.js";
import { client } from "./src/client.js";

const actions = [
  "add",
  "due",
  "check",
  "pause",
  "resume",
  "remove",
  "request",
  "resolve",
];
export default {
  page,
  actions: Object.fromEntries(
    actions.map((id) => [id, (input) => run(input, id)]),
  ),
  async scheduled(input) {
    await run(input);
  },
  async test(input) {
    if (!input.api?.key) throw Error("Enable API access");
    const db = open(input.dataFolder);
    try {
      const { source } = await client(
        db,
        input.api,
        input.settings,
      ).completionSource();
      return {
        message:
          db.list().length +
          " entries · Wishlist storage ready · Completion in " +
          (source === "aurral" ? "Aurral" : "Main"),
      };
    } finally {
      db.close();
    }
  },
};
