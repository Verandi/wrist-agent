import { BaseSideService } from "@zeppos/zml/base-side";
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

const msg = () => "network";

AppSideService(
  BaseSideService({
    onInit() {},
    onRequest(req, res) {
      const p = req.params || {};
      let job;
      if (req.method === "ASK") job = call("/ask", "POST", p);
      else if (req.method === "STATUS") job = call(`/result/${p.job}`);
      else if (req.method === "CANCEL") job = call(`/cancel/${p.job}`, "POST", {});
      else return res(null, { status: "error", error: "internal" });
      job.then((r) => res(null, r)).catch((e) => res(null, { status: "error", error: msg(e) }));
    },
    onRun() {},
    onDestroy() {},
  })
);
