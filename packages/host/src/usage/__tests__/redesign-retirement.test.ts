import { SessionMetadataCapture } from "../session-metadata.js";
import { dashboardBatch, dashboardCall } from "./fixtures/dashboard-ledger.js";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { afterEach, expect, it } from "vitest";
import { DASHBOARD_ROUTES } from "../api-routes.js";
import { openDashboardReader } from "../dashboard-reader.js";
import { startUsageHttpServer } from "../server.js";
import { createFixtureDashboard, cleanupFixtureDashboards } from "./fixtures/dashboard-assets.js";
import { createDashboardFixture, DASHBOARD_NOW } from "./fixtures/dashboard-ledger.js";

const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); cleanupFixtureDashboards(); });
function get(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string; cookie?: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers, agent: false }, res => {
      let body = ""; res.on("data", bytes => { body += bytes; }); res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode!, body, cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] }));
    }); req.on("error", reject); req.end();
  });
}
async function fixture() {
  const f = createDashboardFixture(); closers.push(f.close);
  const reader = openDashboardReader(f.file, { instanceId: "retirement", now: () => DASHBOARD_NOW, serverBuild: "fixture", calibrationMode: () => "auto" })!;
  const secret = randomBytes(32).toString("base64url");
  const server = await startUsageHttpServer({ reader, secret, instanceId: "retirement", serverBuild: "fixture", routes: DASHBOARD_ROUTES, dashboardDir: createFixtureDashboard(), now: () => DASHBOARD_NOW });
  closers.push(() => server.close());
  const nonce = JSON.parse((await get(server.port, "/local/bootstrap-nonce", { Authorization: `Bearer ${secret}` })).body).data.nonce;
  const Cookie = (await get(server.port, `/bootstrap?nonce=${nonce}`)).cookie!;
  return { f, reader, port: server.port, Cookie };
}
it("dictionary and privacy foundations survive the replacement routes", async () => {
  const { f, port, Cookie } = await fixture();
  const privateName = "Inspect /home/private-person/secret-project/session.jsonl";
  const metadata = new SessionMetadataCapture({ path: "synthetic/parent.jsonl", project: null, repo: null, run: null });
  metadata.consume({ type: "session", id: "parent-session", timestamp: new Date(DASHBOARD_NOW).toISOString() }, 0);
  metadata.consume({ type: "session_info", name: privateName }, 1);
  f.ledger.apply(dashboardBatch([dashboardCall("privacy-recent", { ts: DASHBOARD_NOW - 1 })], { sessions: [metadata.session!] }));
  expect(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='dimension_values'").get()).toEqual({ name: "dimension_values" });
  for (const path of ["/api/status", "/api/overview", "/api/sessions", "/api/session/parent-session", "/api/calibration"]) {
    const reply = await get(port, path, { Cookie }); expect(reply.status, path).toBe(200);
    expect(reply.body).not.toMatch(/sourceFile|dbPath|accountLogin|leaseOwner|promptText/);
    expect(reply.body).not.toContain("synthetic/");
    expect(reply.body).not.toContain(f.root);
    expect(reply.body).not.toContain(privateName);
    expect(reply.body).not.toContain("secret-project");
    const data = JSON.parse(reply.body).data;
    if (path === "/api/session/parent-session") expect(data.name).toBe("Inspect …");
    if (path === "/api/overview") expect(data.sessions.rows.find((row: { id: string }) => row.id === "parent-session")?.name).toBe("Inspect …");
    if (path === "/api/sessions") expect(data.rows.find((row: { id: string }) => row.id === "parent-session")?.name).toBe("Inspect …");
  }
});
