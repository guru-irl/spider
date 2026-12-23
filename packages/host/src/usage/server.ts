import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import { DashboardQueryError, type ApiErrorCode, type HttpOptions } from "./dashboard-contract.js";
import { COPILOT_RATE_VERSIONS } from "./rates.js";
import { RESPONSE_CAPS_V4, type CalibrationData, type OverviewDataV4, type SessionData, type StatusData } from "./dashboard-v4-contract.js";
import { createModelNamesReader } from "./model-names.js";
import { supportedDetailId } from "./dashboard-keys.js";
import { validateParams } from "./dashboard-selection.js";
import { equalCredential, hasMintBearer, hasSafeBrowserMetadata, isBrowserMint, parseUsageTarget, usageSecurityHeaders, validateTransport } from "./server-security.js";

import { loadDashboardAssets } from "./dashboard-assets.js";
import { USAGE_HTTP_DRAIN_MS } from "./server-lifecycle.js";
import { USAGE_UPGRADE_MESSAGE } from "./web/upgrade-instructions.js";

function consumeAccount(query: URLSearchParams): string | undefined {
  const values = query.getAll("account");
  if (!values.length) return;
  const account = values[0]!;
  if (values.length !== 1 || (account !== "unknown" && !/^[a-f0-9]{64}$/.test(account))) {
    throw new DashboardQueryError("invalid-query");
  }
  query.delete("account");
  return account;
}

function responseModels(path: string, data: unknown): string[] {
  if (path === "/api/overview") {
    const overview = data as OverviewDataV4;
    return [...overview.models.map(row => row.id), ...overview.buckets.flatMap(bucket => bucket.models.map(row => row.model)), ...overview.flow.edges.map(edge => edge.model)];
  }
  if (path === "/api/session/<id>") {
    const session = data as SessionData;
    return [...session.models.map(row => row.id), ...session.runs.flatMap(run => run.model === null ? [] : [run.model]), ...session.flow.edges.map(edge => edge.model)];
  }
  if (path === "/api/calibration") {
    const calibration = data as CalibrationData;
    return [...calibration.rates.map(row => row.model), ...calibration.unpricedModels.flatMap(row => row.model === null ? [] : [row.model])];
  }
  return [];
}

const errors = {
  unauthorized: [401, "Unauthorized"], forbidden: [403, "Forbidden"], "invalid-query": [400, "Invalid query"],
  "ledger-changed": [409, "Ledger changed"], "ledger-unavailable": [503, "Ledger unavailable"],
  "upgrade-required": [503, USAGE_UPGRADE_MESSAGE],
  "unsupported-schema": [503, "Unsupported schema"], busy: [503, "Busy"], internal: [500, "Internal error"],
  "rate-limited": [429, "Rate limited"], "response-limit": [413, "Response limit"],
  "method-not-allowed": [405, "Method not allowed"], "not-found": [404, "Not found"],
} as const satisfies Record<ApiErrorCode, readonly [number, string]>;
function fail(res: ServerResponse, code: keyof typeof errors, path?: string, sessionNotFound = false): void {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (code === "method-not-allowed") {
    res.setHeader("Allow", path === "/bootstrap" || path === "/local/bootstrap-nonce" ? "GET" : "GET, HEAD");
  }
  const body = JSON.stringify({ apiVersion: 1, error: { code: code satisfies ApiErrorCode, message: sessionNotFound ? "Session not found" : errors[code][1] } });
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.writeHead(errors[code][0]);
  res.end(res.req.method === "HEAD" ? undefined : body);
}

function send(res: ServerResponse, body: string, maximum: number): boolean {
  if (Buffer.byteLength(body) > maximum) { res.setHeader("Content-Type", "application/json; charset=utf-8"); fail(res, "response-limit"); return false; }
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.end(res.req.method === "HEAD" ? undefined : body);
  return true;
}

/**
 * The launcher owns a fresh 32-byte HttpOptions.secret and its private lockfile.
 * Nonces and independent cookies exist only in this server instance. Cookies last
 * until browser/session, idle expiry or server shutdown. A port-qualified name prevents
 * collisions, not exposure to another service on the same loopback hostname.
 */
type HttpTestTiming = { headersTimeoutMs?: number; connectionsCheckingIntervalMs?: number };
export async function startUsageHttpServer(options: HttpOptions, testTiming?: HttpTestTiming): Promise<{ pid: number; port: number; close(): Promise<void> }> {
  const assets = await loadDashboardAssets(options.dashboardDir);
  return startUsageHttpServerWithAssets(options, assets, testTiming);
}

/** Boot loads assets before starting any reader or participant. */
export async function startUsageHttpServerWithAssets(options: HttpOptions, assets: Awaited<ReturnType<typeof loadDashboardAssets>>, testTiming: HttpTestTiming = {}): Promise<{ pid: number; port: number; close(): Promise<void> }> {
  const now = options.now ?? Date.now;
  const modelNames = options.modelNamesFile ? createModelNamesReader(options.modelNamesFile) : undefined;
  // A random instance secret binds lookups even if options.instanceId and clocks are reused.
  const instanceKey = randomBytes(32);
  const hash = (value: string) => createHmac("sha256", instanceKey).update(value).digest("hex");
  let port = 0;
  let reader = options.reader;
  let lastOpenAt = -Infinity;
  let unavailableCode: keyof typeof errors = "ledger-unavailable";
  const fallbackStatus = (scoped: boolean): StatusData => {
    const last = scoped ? null : options.ingestStatus?.().lastIngestAt;
    return { lastIngestAt: typeof last === "number" && Number.isSafeInteger(last) && last >= 0 ? last : null,
      collector: "none", latestCounterAt: null, serverBuild: options.serverBuild,
      rateVersions: COPILOT_RATE_VERSIONS.map(rate => rate.id) };
  };
  const statusEnvelope = (scoped: boolean) => {
    const timestamp = now(), date = new Date(timestamp);
    return { apiVersion: 1, revision: `${options.instanceId}:unavailable`, generatedAt: timestamp,
      period: { start: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1), end: timestamp }, data: fallbackStatus(scoped) };
  };
  const nonces = new Map<string, { value: string; issuedAt: number; openerSessionId?: string }>();
  const sessions = new Map<string, { value: string; lastUsedAt: number; openerSessionId?: string }>();
  let authenticatedRequests: number[] = [];
  let unauthenticatedRequests: number[] = [];
  let crossSiteRequests: number[] = [];
  const securityHeaders = usageSecurityHeaders();
  const idleMs = options.idleMs ?? 1_800_000;
  const sweepCredentials = () => {
    const timestamp = now();
    for (const [key, record] of nonces) if (timestamp < record.issuedAt || timestamp >= record.issuedAt + 60_000) nonces.delete(key);
    for (const [key, record] of sessions) if (timestamp < record.lastUsedAt || timestamp >= record.lastUsedAt + idleMs) sessions.delete(key);
  };
  const sweepTimer = setInterval(sweepCredentials, 1000);
  sweepTimer.unref();
  const requireSession = (req: IncomingMessage) => {
    sweepCredentials();
    const cookies = req.headers.cookie?.split(";").map(value => value.trim()).filter(value => value.startsWith(`spider_usage_${port}=`)) ?? [];
    const credential = cookies.length === 1 ? cookies[0]!.slice(`spider_usage_${port}=`.length) : undefined;
    const session = credential ? sessions.get(hash(credential)) : undefined;
    return session && equalCredential(credential, session.value) ? session : undefined;
  };
  let deadline = now() + idleMs;
  let idleTimer: ReturnType<typeof setTimeout>;
  let closePromise: Promise<void> | undefined;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (now() >= deadline) void close().catch(() => {});
      else armIdle();
    }, Math.max(1, deadline - now()));
    idleTimer.unref();
  };
  const activity = () => { deadline = now() + idleMs; armIdle(); };
  const server = createServer({ headersTimeout: testTiming.headersTimeoutMs ?? 5000, requestTimeout: 10_000, keepAliveTimeout: 2000,
    connectionsCheckingInterval: testTiming.connectionsCheckingIntervalMs ?? 1000, maxHeaderSize: 16_384 }, (req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);
    const rawAsset = req.url?.startsWith("/assets/") === true;
    const target = parseUsageTarget(req.url);
    const credentialRoute = target?.pathname === "/bootstrap" || target?.pathname === "/local/bootstrap-nonce";
    const session = credentialRoute ? undefined : requireSession(req);
    // A live nonce is a credential. Check its instance-local record without sweeping either store.
    const bootstrapValue = target?.pathname === "/bootstrap" ? target.searchParams.get("nonce") : undefined;
    const bootstrapRecord = bootstrapValue ? nonces.get(hash(bootstrapValue)) : undefined;
    const liveBootstrap = bootstrapRecord && equalCredential(bootstrapValue!, bootstrapRecord.value) &&
      now() >= bootstrapRecord.issuedAt && now() < bootstrapRecord.issuedAt + 60_000;
    // Rejected browser traffic has its own bounded window, never owner admission.
    if (!hasSafeBrowserMetadata(req, port, target?.pathname ?? "")) {
      crossSiteRequests = crossSiteRequests.filter(timestamp => timestamp > now() - 60_000);
      if (crossSiteRequests.length >= 120) { fail(res, "rate-limited"); return; }
      crossSiteRequests.push(now());
    } else if (!session && !liveBootstrap && !(target?.pathname === "/local/bootstrap-nonce" && hasMintBearer(req, options.secret))) {
      unauthenticatedRequests = unauthenticatedRequests.filter(timestamp => timestamp > now() - 60_000);
      if (unauthenticatedRequests.length >= 120) { fail(res, "rate-limited"); return; }
      unauthenticatedRequests.push(now());
    }
    // Asset targets are never URL-normalized, decoded or joined to filesystem paths.
    // Authenticate even malformed asset paths before disclosing the exact-map result.
    if (rawAsset) {
      if (!validateTransport(req, port, "/assets/")) { fail(res, "forbidden"); return; }
      if (!session) { fail(res, "unauthorized"); return; }
      if (req.method !== "GET" && req.method !== "HEAD") { fail(res, "method-not-allowed"); return; }
      authenticatedRequests = authenticatedRequests.filter(timestamp => timestamp > now() - 60_000);
      if (authenticatedRequests.length >= 600) { fail(res, "rate-limited"); return; }
      authenticatedRequests.push(now());
      session.lastUsedAt = now();
      const asset = assets.get(req.url!);
      if (!asset) { fail(res, "not-found"); return; }
      res.setHeader("Content-Type", asset.contentType); res.setHeader("Cache-Control", asset.cacheControl);
      res.setHeader("Content-Length", asset.body.length); res.end(req.method === "HEAD" ? undefined : asset.body); activity(); return;
    }
    if (!target) { fail(res, "invalid-query"); return; }
    if (!validateTransport(req, port, target.pathname)) { fail(res, "forbidden"); return; }
    // Authenticate all non-credential paths, including unknown paths, before method/query disclosure.
    if (!credentialRoute && !session) { fail(res, "unauthorized"); return; }
    if (req.method !== "GET" && req.method !== "HEAD") { fail(res, "method-not-allowed", target.pathname); return; }
    try {
      if (Buffer.byteLength(target.search.slice(1)) > 8192) throw new DashboardQueryError("invalid-query");
      const keys = [...target.searchParams.keys()];
      validateParams(target.searchParams, keys);
    } catch { fail(res, "invalid-query"); return; }
    if ((target.pathname === "/local/bootstrap-nonce" || target.pathname === "/bootstrap") && req.method === "HEAD") {
      fail(res, "method-not-allowed", target.pathname); return;
    }
    if (target.pathname === "/local/bootstrap-nonce") {
      if (isBrowserMint(req)) { fail(res, "forbidden"); return; }
      if (!hasMintBearer(req, options.secret)) { fail(res, "unauthorized"); return; }
      if (target.search) { fail(res, "invalid-query"); return; }
      const openerSessionId = req.headers["x-spider-opener-session"];
      if (openerSessionId !== undefined && !supportedDetailId(openerSessionId)) { fail(res, "invalid-query"); return; }
      sweepCredentials();
      if (nonces.size >= 64) { fail(res, "rate-limited"); return; }
      const timestamp = now();
      const date = new Date(timestamp);
      const nonce = randomBytes(32).toString("base64url");
      nonces.set(hash(nonce), { value: nonce, issuedAt: timestamp, openerSessionId });
      send(res, JSON.stringify({ apiVersion: 1, revision: `${options.instanceId}:bootstrap`, generatedAt: timestamp,
        period: { start: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1), end: timestamp }, data: { nonce } }), 8192); return;
    }
    if (target.pathname === "/bootstrap") {
      const query = target.searchParams;
      if ([...query.keys()].length !== 1 || !query.get("nonce") || !query.has("nonce")) { fail(res, "invalid-query"); return; }
      sweepCredentials();
      const value = query.get("nonce")!;
      const record = nonces.get(hash(value));
      if (!record || !equalCredential(value, record.value) || now() < record.issuedAt || now() >= record.issuedAt + 60_000) {
        if (record) nonces.delete(hash(value));
        fail(res, "unauthorized"); return;
      }
      nonces.delete(hash(value)); // Synchronous consumption happens before any response or await.
      const existing = requireSession(req);
      if (existing) {
        existing.lastUsedAt = now();
        existing.openerSessionId = record.openerSessionId;
      } else {
        if (sessions.size >= 32) {
          let oldest: string | undefined;
          let oldestAt = Infinity;
          for (const [key, record] of sessions) {
            if (record.lastUsedAt < oldestAt) { oldest = key; oldestAt = record.lastUsedAt; }
          }
          if (oldest !== undefined) sessions.delete(oldest);
        }
        const session = randomBytes(32).toString("base64url");
        sessions.set(hash(session), { value: session, lastUsedAt: now(), openerSessionId: record.openerSessionId });
        res.setHeader("Set-Cookie", `spider_usage_${port}=${session}; HttpOnly; SameSite=Strict; Path=/`);
      }
      res.setHeader("Content-Length", 0);
      res.writeHead(303, { Location: "/" });
      res.end(); activity(); return;
    }
    // Backup for the early shared cookie gate; every data route still requires a session.
    if (!session) { fail(res, "unauthorized"); return; }
    authenticatedRequests = authenticatedRequests.filter(timestamp => timestamp > now() - 60_000);
    if (authenticatedRequests.length >= 600) { fail(res, "rate-limited"); return; }
    authenticatedRequests.push(now());
    session.lastUsedAt = now();
    if (target.pathname === "/") {
      if (target.search) { fail(res, "invalid-query"); return; }
      const asset = assets.get("/")!;
      res.setHeader("Content-Type", asset.contentType); res.setHeader("Cache-Control", asset.cacheControl);
      res.setHeader("Content-Length", asset.body.length); res.end(req.method === "HEAD" ? undefined : asset.body); activity(); return;
    }
    const dynamicId = /^\/api\/session\/([^/]+)$/.exec(target.pathname)?.[1];
    const route = options.routes.find(route => route.path === target.pathname) ??
      (dynamicId ? options.routes.find(route => route.path === "/api/session/<id>") : undefined);
    if (route) {
      const maximum = RESPONSE_CAPS_V4[route.path as keyof typeof RESPONSE_CAPS_V4] ?? route.responseCap ?? 1024 * 1024;
      let account: string | undefined;
      try {
        account = consumeAccount(target.searchParams);
        let sessionId: string | undefined;
        if (dynamicId) {
          try { sessionId = decodeURIComponent(dynamicId); } catch { throw new DashboardQueryError("invalid-query"); }
          if (!supportedDetailId(sessionId)) throw new DashboardQueryError("invalid-query");
        }
        if (target.pathname === "/api/status") validateParams(target.searchParams, []);
        if (!reader && options.retryOpenReader && now() - lastOpenAt >= 5000) {
          lastOpenAt = now();
          try { reader = options.retryOpenReader(); unavailableCode = "ledger-unavailable"; }
          catch (error) { unavailableCode = error instanceof DashboardQueryError ? error.code : "internal"; }
        }
        if (!reader) {
          if (target.pathname === "/api/status") send(res, JSON.stringify(statusEnvelope(account !== undefined)), maximum);
          else fail(res, unavailableCode);
          return;
        }
        const envelope = reader.snapshot(snapshot => {
          // A legacy reader that ignores the selector must not serve All.
          if (account !== undefined && (account === "unknown" ? snapshot.scope?.kind !== "unknown"
            : snapshot.scope?.kind !== "account" || snapshot.scope.id !== account)) {
            throw new DashboardQueryError("ledger-unavailable");
          }
          const ctx = Object.freeze({ ...snapshot, viewerSessionId: session.openerSessionId });
          const timestamp = ctx.now();
          const date = new Date(timestamp);
          const data = route.handle(ctx, target.searchParams, sessionId);
          const ids = modelNames ? responseModels(route.path, data) : [];
          const names = ids.length ? modelNames!(ids) : {};
          return { apiVersion: 1, revision: ctx.revision, generatedAt: timestamp,
            period: route.responsePeriod?.(ctx, target.searchParams, data) ?? { start: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1), end: timestamp },
            ...(Object.keys(names).length ? { modelNames: names } : {}), data };
        }, account);
        let body = JSON.stringify(envelope);
        if (Buffer.byteLength(body) > maximum && "modelNames" in envelope) {
          const { modelNames: _names, ...withoutNames } = envelope;
          body = JSON.stringify(withoutNames);
        }
        if (send(res, body, maximum) && target.pathname !== "/api/status") activity();
        return;
      } catch (error) {
        const code = error instanceof DashboardQueryError && Object.hasOwn(errors, error.code) ? error.code as keyof typeof errors : "internal";
        if (target.pathname === "/api/status" && code === "ledger-unavailable") {
          try { send(res, JSON.stringify(statusEnvelope(account !== undefined)), maximum); } catch { fail(res, "internal"); }
        } else fail(res, code, undefined, route.path === "/api/session/<id>" && code === "not-found");
        return;
      }
    }
    fail(res, "not-found");
  });
  server.maxConnections = 32;
  server.maxRequestsPerSocket = 100;
  server.setTimeout(10_000, socket => socket.destroy());
  server.on("connect", (_req, socket) => {
    const body = JSON.stringify({ apiVersion: 1, error: { code: "invalid-query", message: "Invalid query" } });
    const headers = Object.entries(securityHeaders).map(([name, value]) => `${name}: ${value}`).join("\r\n");
    socket.end(`HTTP/1.1 400 Bad Request\r\n${headers}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  });
  server.on("clientError", (error, socket) => {
    if (!socket.writable || (error as NodeJS.ErrnoException).code === "ERR_HTTP_REQUEST_TIMEOUT" ||
      !(error as Error & { rawPacket?: Buffer }).rawPacket?.length) { socket.destroy(); return; }
    const body = JSON.stringify({ apiVersion: 1, error: { code: "invalid-query", message: "Invalid query" } });
    const headers = Object.entries(securityHeaders).map(([name, value]) => `${name}: ${value}`).join("\r\n");
    const head = (error as Error & { rawPacket?: Buffer }).rawPacket?.subarray(0, 5).toString() === "HEAD ";
    socket.end(`HTTP/1.1 400 Bad Request\r\n${headers}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${head ? "" : body}`);
  });
  const close = (): Promise<void> => closePromise ??= (async () => {
    clearTimeout(idleTimer);
    clearInterval(sweepTimer);
    await new Promise<void>((resolve, reject) => {
      const force = setTimeout(() => server.closeAllConnections(), USAGE_HTTP_DRAIN_MS);
      force.unref();
      server.close(error => { clearTimeout(force); if (error) reject(error); else resolve(); });
      server.closeIdleConnections();
    });
    try { await options.onClose?.(); } finally { reader?.close(); nonces.clear(); sessions.clear(); }
  })();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
  port = (server.address() as import("node:net").AddressInfo).port;
  armIdle();
  return { pid: process.pid, port, close };
}
