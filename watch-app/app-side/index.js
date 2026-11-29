import { BaseSideService, convertLib } from "@zeppos/zml/base-side";
import { BRIDGE_URL, WATCH_TOKEN } from "./config";

const parse = (b) => (typeof b === "string" ? JSON.parse(b) : b);

async function call(path, method = "GET", body) {
  const res = await fetch({
    url: BRIDGE_URL + path,
    method,
    headers: { "Content-Type": "application/json", "X-Token": WATCH_TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  });
  return parse(res.body);
}

const netErr = () => ({ status: "error", error: "network" });

AppSideService(
  BaseSideService({
    onInit() {},

    onRequest(req, res) {
      const p = req.params || {};
      if (req.method === "MEDIA") return this.fetchMedia(p, res);
      let job;
      if (req.method === "ASK") job = call("/ask", "POST", p);
      else if (req.method === "STATUS") job = call(`/result/${p.job}`);
      else if (req.method === "CANCEL") job = call(`/cancel/${p.job}`, "POST", {});
      else if (req.method === "PRESS") job = call("/press", "POST", p);
      else if (req.method === "TOPICS") job = call(`/topics?limit=${p.limit || 40}`);
      else if (req.method === "HISTORY") job = call(`/topics/${p.topic}/messages?limit=${p.limit || 8}`);
      else if (req.method === "PIN") job = call(`/topics/${p.topic}/pin`, "POST", { pinned: !!p.pinned });
      else if (req.method === "NEW_TOPIC") job = call("/topics", "POST", { title: p.title });
      else return res(null, { status: "error", error: "internal" });
      job.then((r) => res(null, r)).catch(() => res(null, netErr()));
    },

    // Download an image/audio from the bridge, convert images to the watch format, push it to the watch.
    fetchMedia(p, res) {
      if (!/^[0-9a-f]{12}\.(png|mp3)$/.test(p.id || "")) return res(null, { ok: false, error: "internal" });
      const task = this.download(`${BRIDGE_URL}/media/${p.id}`, {
        headers: { "X-Token": WATCH_TOKEN },
        timeout: 60000,
        filePath: p.id,
      });
      if (!task) return res(null, { ok: false, error: "network" });
      task.onSuccess = async (data) => {
        try {
          if (p.kind === "image") await convertLib.convert({ filePath: data.filePath, targetFilePath: data.filePath });
          this.sendFile(data.filePath, { id: p.id, kind: p.kind });
          res(null, { ok: true });
        } catch (e) {
          res(null, { ok: false, error: "internal" });
        }
      };
      task.onFail = () => res(null, { ok: false, error: "network" });
    },

    onRun() {},
    onDestroy() {},
  })
);
