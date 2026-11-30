import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import {
  clientErrorMessage, createServer, sessionExpired, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS
} from "../src/server";
import { OperationalLogger } from "../src/logs";
import type { CrawlerManager } from "../src/crawler";
import type { ChatIndex } from "../src/chat-index";

test("concurrent wrong passwords cannot exceed the login limit", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "auth-hardening-"));
  const directories = Object.fromEntries(["config", "data", "logs", "public"].map((name) => [name, path.join(root, name)]));
  await Promise.all(Object.values(directories).map((directory) => mkdir(directory)));
  const app = createServer({
    configDir: directories.config, dataDir: directories.data, logsDir: directories.logs, publicDir: directories.public,
    sessionSecret: "synthetic-auth-hardening-session-secret-0000000", trustProxy: false,
    crawler: { snapshots: () => [] } as unknown as CrawlerManager,
    chatIndex: {} as ChatIndex, logger: new OperationalLogger(directories.logs)
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    // Login handlers log without awaiting; retry while those writes settle.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const post = (route: string, body: unknown) => fetch(`${base}${route}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const credentials = { username: "fixture-admin", password: "Synthetic-Test-Password-2026!" };
  assert.equal((await post("/api/auth/setup", credentials)).status, 201);

  const statuses = await Promise.all(Array.from({ length: 12 }, () =>
    post("/api/auth/login", { username: credentials.username, password: "wrong-password" }).then((response) => response.status)));
  assert.equal(statuses.filter((status) => status === 401).length, 5);
  assert.equal(statuses.filter((status) => status === 429).length, 7);
  // Even the right password is refused while the window is closed.
  assert.equal((await post("/api/auth/login", credentials)).status, 429);
});

test("sessions expire after inactivity or a maximum lifetime", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  assert.equal(sessionExpired({ loggedInAt: now - 60_000, lastSeenAt: now - 60_000 }, now), false);
  assert.equal(sessionExpired({ loggedInAt: now - 60_000, lastSeenAt: now - SESSION_IDLE_MS - 1 }, now), true);
  assert.equal(sessionExpired({ loggedInAt: now - SESSION_ABSOLUTE_MS - 1, lastSeenAt: now }, now), true);
  // Sessions created before login timestamps existed are treated as expired.
  assert.equal(sessionExpired({}, now), true);
});

test("system error text with internal paths is not sent to clients", () => {
  const missing = Object.assign(new Error("ENOENT: no such file or directory, open '/data/secret/path'"), { code: "ENOENT" });
  assert.equal(clientErrorMessage(missing), "요청한 항목을 찾을 수 없습니다.");
  const sqlite = Object.assign(new Error("database is locked: /data/.chzzk-index/chat.sqlite"), { code: "ERR_SQLITE_ERROR" });
  assert.doesNotMatch(clientErrorMessage(sqlite), /\/data/);
  assert.equal(clientErrorMessage(new Error("허용되지 않은 경로입니다.")), "허용되지 않은 경로입니다.");
});
