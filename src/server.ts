import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { rmdir, stat, unlink } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import type { ArchiveStore } from "./archive-store";
import express, { type NextFunction, type Request, type Response } from "express";
import session from "express-session";
import { archiveDays, listArchive } from "./archive";
import { assertArchiveFile, assertPublicArchivePath, normalizeRelativePath, resolveExistingInside } from "./paths";
import type { CrawlerManager } from "./crawler";
import type { ChatIndex } from "./chat-index";
import type { EmojiStore } from "./emoji-store";
import type { CookieMonitor } from "./cookie-monitor";
import type { McpKeyStore } from "./mcp-keys";
import { createMcpRouter } from "./mcp";
import { readPublicSettings, readRawSettings, updateSettings } from "./settings";
import { adminExists, createAdmin, verifyAdmin } from "./admin";
import { analyzeLog, assertLogFile, listLogs, logTimeline, type OperationalLogger } from "./logs";

declare module "express-session" {
  interface SessionData {
    authenticated?: boolean;
    username?: string;
    csrf?: string;
    loggedInAt?: number;
    lastSeenAt?: number;
  }
}

interface ServerOptions {
  dataDir: string;
  logsDir: string;
  configDir: string;
  publicDir: string;
  sessionSecret: string;
  trustProxy: boolean;
  crawler: CrawlerManager;
  chatIndex: ChatIndex;
  logger: OperationalLogger;
  archiveStore?: ArchiveStore;
  emojiStore?: EmojiStore;
  cookieMonitor?: CookieMonitor;
  mcpKeys?: McpKeyStore;
  version?: string;
}

const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const LOGIN_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60_000;
/** A session ends after this much inactivity, or this long after login, even if the browser keeps the cookie. */
export const SESSION_IDLE_MS = 12 * 60 * 60_000;
export const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60_000;

function pruneLoginAttempts(now: number) {
  if (loginAttempts.size < 1000) return;
  for (const [key, attempt] of loginAttempts) if (attempt.resetAt <= now) loginAttempts.delete(key);
}

export function sessionExpired(session: { loggedInAt?: number; lastSeenAt?: number }, now: number) {
  const loggedInAt = session.loggedInAt ?? 0;
  const lastSeenAt = session.lastSeenAt ?? loggedInAt;
  return now - lastSeenAt > SESSION_IDLE_MS || now - loggedInAt > SESSION_ABSOLUTE_MS;
}

/** Node system and SQLite errors carry a code and may include internal paths; never send their text to the client. */
export function clientErrorMessage(error: unknown) {
  if (!(error instanceof Error)) return "요청 처리 중 오류가 발생했습니다.";
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return "요청한 항목을 찾을 수 없습니다.";
  if (typeof code === "string") return "요청 처리 중 오류가 발생했습니다.";
  return error.message;
}

export function sessionCookie(secure: boolean) {
  return {
    httpOnly: true,
    sameSite: "strict" as const,
    secure
  };
}

function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createServer(options: ServerOptions) {
  const app = express();
  if (options.trustProxy) app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_, response, next) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    );
    next();
  });
  app.use(express.json({ limit: "64kb" }));
  app.use(
    session({
      name: "chzzk_archive_sid",
      secret: options.sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: sessionCookie(options.trustProxy)
    })
  );

  // Server-side expiry: the cookie itself stays a browser-session cookie.
  app.use((request, response, next) => {
    if (!request.session.authenticated) return next();
    const now = Date.now();
    if (sessionExpired(request.session, now)) {
      const username = request.session.username;
      // regenerate() drops the stored session and gives the request a fresh, unauthenticated one.
      return request.session.regenerate((error) => {
        if (error) return next(error);
        void options.logger.log("auth", "info", "session_expired", "관리자 세션이 만료되었습니다.", { username, ip: request.ip });
        next();
      });
    }
    // Touch at most once a minute so idle tracking does not rewrite the session on every request.
    if (!request.session.lastSeenAt || now - request.session.lastSeenAt > 60_000) request.session.lastSeenAt = now;
    next();
  });

  const requireAuth = (request: Request, response: Response, next: NextFunction) => {
    if (!request.session.authenticated) return response.status(401).json({ error: "로그인이 필요합니다." });
    next();
  };
  const requireCsrf = (request: Request, response: Response, next: NextFunction) => {
    const token = request.header("x-csrf-token") || "";
    if (!request.session.csrf || !safeEqual(token, request.session.csrf)) {
      return response.status(403).json({ error: "요청 검증에 실패했습니다." });
    }
    next();
  };

  app.get("/healthz", (_, response) => response.json({ ok: true }));
  app.get("/api/auth/session", async (request, response, next) => {
    try {
      if (!(await adminExists(options.configDir))) {
        return response.json({ authenticated: false, setupRequired: true });
      }
      if (!request.session.authenticated) return response.json({ authenticated: false, setupRequired: false });
      request.session.csrf ||= randomBytes(24).toString("base64url");
      response.json({
        authenticated: true,
        setupRequired: false,
        username: request.session.username,
        csrf: request.session.csrf
      });
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/auth/setup", async (request, response, next) => {
    try {
      if (await adminExists(options.configDir)) {
        return response.status(409).json({ error: "관리자 계정이 이미 설정되어 있습니다." });
      }
      const created = await createAdmin(options.configDir, request.body?.username, request.body?.password);
      void options.logger.log("auth", "info", "admin_created", "최초 관리자 계정을 생성했습니다.", {
        username: created.username,
        ip: request.ip
      });
      response.status(201).json({ created: true, username: created.username });
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/auth/login", async (request, response, next) => {
    try {
      if (!(await adminExists(options.configDir))) {
        return response.status(409).json({ error: "먼저 관리자 계정을 설정해야 합니다.", setupRequired: true });
      }
    const key = request.ip || "unknown";
    const now = Date.now();
    pruneLoginAttempts(now);
    const previous = loginAttempts.get(key);
    const attempt = previous && previous.resetAt > now ? previous : undefined;
    if (attempt && attempt.count >= LOGIN_LIMIT) {
      void options.logger.log("auth", "warn", "login_rate_limited", "로그인 시도가 제한되었습니다.", {
        ip: request.ip
      });
      return response.status(429).json({ error: "로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요." });
    }
    // Count the attempt before the (slow, asynchronous) password check so that
    // concurrent requests cannot all pass the limit check at once.
    loginAttempts.set(key, { count: (attempt?.count ?? 0) + 1, resetAt: now + LOGIN_WINDOW_MS });
    const username = typeof request.body?.username === "string" ? request.body.username : "";
    if (!(await verifyAdmin(options.configDir, username, request.body?.password))) {
      void options.logger.log("auth", "warn", "login_failed", "관리자 로그인에 실패했습니다.", {
        username,
        ip: request.ip
      });
      return response.status(401).json({ error: "아이디 또는 비밀번호가 올바르지 않습니다." });
    }
    loginAttempts.delete(key);
    request.session.regenerate((error) => {
      if (error) return response.status(500).json({ error: "세션을 만들 수 없습니다." });
      const loggedInAt = Date.now();
      request.session.authenticated = true;
      request.session.username = username;
      request.session.loggedInAt = loggedInAt;
      request.session.lastSeenAt = loggedInAt;
      request.session.csrf = randomBytes(24).toString("base64url");
      void options.logger.log("auth", "info", "login_succeeded", "관리자 로그인에 성공했습니다.", {
        username,
        ip: request.ip
      });
      response.json({ authenticated: true, username, csrf: request.session.csrf });
    });
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/auth/logout", requireAuth, requireCsrf, (request, response) => {
    void options.logger.log("auth", "info", "logout", "관리자가 로그아웃했습니다.", {
      username: request.session.username,
      ip: request.ip
    });
    request.session.destroy(() => response.status(204).end());
  });

  app.get("/api/status", requireAuth, (_, response) => response.json(options.crawler.snapshots()));
  app.get("/api/settings", requireAuth, async (_request, response, next) => {
    try {
      response.setHeader("Cache-Control", "no-store");
      response.json(await readPublicSettings(options.configDir));
    } catch (error) {
      next(error);
    }
  });
  app.put("/api/settings", requireAuth, requireCsrf, async (request, response, next) => {
    try {
      const settings = await updateSettings(options.configDir, request.body);
      await options.crawler.reload();
      void options.cookieMonitor?.check().catch(() => {});
      void options.logger.log("settings", "info", "settings_updated", "크롤러 설정을 저장하고 적용했습니다.", {
        username: request.session.username,
        streamerCount: settings.streamers.length,
        enabledStreamerCount: settings.streamers.filter((streamer) => streamer.enabled).length,
        crawler: settings.crawler,
        credentialsConfigured: settings.credentials.nidAutConfigured && settings.credentials.nidSesConfigured
      });
      response.json(settings);
    } catch (error) {
      next(error);
    }
  });
  if (options.mcpKeys) {
    const keys = options.mcpKeys;
    app.use("/mcp", createMcpRouter({
      dataDir: options.dataDir, chatIndex: options.chatIndex, keys, logger: options.logger, version: options.version || "0.0.0"
    }));
    app.get("/api/mcp-keys", requireAuth, async (_request, response, next) => {
      try {
        response.setHeader("Cache-Control", "no-store");
        response.json(await keys.list());
      } catch (error) { next(error); }
    });
    app.post("/api/mcp-keys", requireAuth, requireCsrf, async (request, response, next) => {
      try {
        const created = await keys.create(request.body?.name);
        void options.logger.log("settings", "warn", "mcp_key_created", "MCP 접근 키를 발급했습니다.", { username: request.session.username, name: created.name });
        response.setHeader("Cache-Control", "no-store");
        response.status(201).json(created);
      } catch (error) { next(error); }
    });
    app.delete("/api/mcp-keys/:id", requireAuth, requireCsrf, async (request, response, next) => {
      try {
        if (!(await keys.revoke(request.params.id))) return response.status(404).json({ error: "키를 찾을 수 없습니다." });
        void options.logger.log("settings", "warn", "mcp_key_revoked", "MCP 접근 키를 폐기했습니다.", { username: request.session.username });
        response.status(204).end();
      } catch (error) { next(error); }
    });
  }
  app.get("/api/cookie-status", requireAuth, (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.json(options.cookieMonitor?.snapshot() ?? { state: "unknown", message: "", checkedAt: null });
  });
  app.post("/api/cookie-status/check", requireAuth, requireCsrf, async (_request, response, next) => {
    try {
      if (!options.cookieMonitor) throw new Error("쿠키 확인 기능이 활성화되지 않았습니다.");
      response.json(await options.cookieMonitor.check());
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/files", requireAuth, async (request, response, next) => {
    try {
      const day = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
      const from = day(request.query.from);
      const to = day(request.query.to);
      const undated = request.query.undated === "1";
      response.json(await listArchive(options.dataDir, request.query.path || "", options.archiveStore,
        from || to || undated ? { from, to, undated } : undefined));
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/files/days", requireAuth, async (request, response, next) => {
    try {
      response.json(await archiveDays(options.dataDir, request.query.path || ""));
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/files/download", requireAuth, async (request, response, next) => {
    try {
      const relative = assertPublicArchivePath(request.query.path);
      assertArchiveFile(relative);
      if (options.archiveStore && relative.endsWith(".jsonl")) {
        await options.archiveStore.withFile(relative, async () => {
          const resolved = await options.archiveStore!.resolve(relative);
          const format = request.query.format || "jsonl";
          if (!["jsonl", "raw", "gzip"].includes(String(format))) throw new Error("다운로드 형식이 올바르지 않습니다.");
          if (format === "gzip" && resolved.encoding !== "gzip") throw new Error("압축 파일이 아닙니다.");
          const encoded = format === "gzip";
          void options.logger.log("files", "info", "archive_downloaded", "채팅 아카이브를 다운로드했습니다.", {
            username: request.session.username,
            path: relative,
            format: String(format)
          });
          response.attachment(path.basename(relative) + (encoded ? ".gz" : ""));
          response.type(encoded ? "application/gzip" : "application/x-ndjson");
          const source = createReadStream(resolved.physicalPath);
          // pipeline destroys the source and decoder on client disconnect.
          if (resolved.encoding === "gzip" && !encoded) await pipeline(source, createGunzip(), response);
          else await pipeline(source, response);
        });
        return;
      }
      const filePath = await resolveExistingInside(options.dataDir, relative);
      assertArchiveFile(filePath);
      if (!(await stat(filePath)).isFile()) throw new Error("파일이 아닙니다.");
      void options.logger.log("files", "info", "archive_downloaded", "채팅 아카이브를 다운로드했습니다.", {
        username: request.session.username,
        path: normalizeRelativePath(request.query.path)
      });
      response.download(filePath, path.basename(filePath));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/files/policy", requireAuth, async (_request, response, next) => {
    try {
      response.json({ deleteEnabled: (await readRawSettings(options.configDir)).crawler.webDeleteEnabled });
    } catch (error) {
      next(error);
    }
  });
  app.delete("/api/files", requireAuth, requireCsrf, async (request, response, next) => {
    try {
      if (!(await readRawSettings(options.configDir)).crawler.webDeleteEnabled) {
        response.status(403).json({ error: "웹 삭제 기능이 꺼져 있습니다. 설정에서 켠 뒤 다시 시도하세요." });
        return;
      }
      const relative = assertPublicArchivePath(request.query.path);
      if (!relative) throw new Error("채팅 저장소 루트는 삭제할 수 없습니다.");
      if (options.archiveStore && relative.endsWith(".jsonl")) {
        const active = options.crawler.snapshots().some(worker => worker.file === relative);
        if (active) throw new Error("현재 수집 중인 채팅 파일은 삭제할 수 없습니다.");
        await options.archiveStore.remove(relative, () => options.crawler.snapshots().some(worker => worker.file === relative));
        options.chatIndex.removeFile(relative);
        void options.logger.log("files", "warn", "archive_deleted", "채팅 아카이브 항목을 삭제했습니다.", {
          username: request.session.username,
          path: relative,
          type: "file"
        });
        response.status(204).end();
        return;
      }
      const target = await resolveExistingInside(options.dataDir, relative);
      const info = await stat(target);
      if (info.isDirectory()) {
        try {
          await rmdir(target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY") {
            throw new Error("폴더 안의 채팅 파일을 먼저 삭제해야 합니다.");
          }
          throw error;
        }
      } else {
        assertArchiveFile(target);
        const active = options.crawler.snapshots().some((worker) => worker.file === relative);
        if (active) throw new Error("현재 수집 중인 채팅 파일은 삭제할 수 없습니다.");
        await unlink(target);
        options.chatIndex.removeFile(relative);
      }
      void options.logger.log("files", "warn", "archive_deleted", "채팅 아카이브 항목을 삭제했습니다.", {
        username: request.session.username,
        path: relative,
        type: info.isDirectory() ? "directory" : "file"
      });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/analysis", requireAuth, async (request, response, next) => {
    try {
      const offset = Math.max(0, Number.parseInt(String(request.query.offset || "0"), 10) || 0);
      const requestedLimit = String(request.query.limit || "200");
      const limit = requestedLimit === "all"
        ? null
        : Math.min(1000, Math.max(1, Number.parseInt(requestedLimit, 10) || 200));
      const result = await options.chatIndex.analyze(assertPublicArchivePath(request.query.path), {
        user: typeof request.query.user === "string" ? request.query.user : undefined,
        query: typeof request.query.q === "string" ? request.query.q : undefined,
        offset,
        limit
      });
      // The viewer only needs display fields. Raw extras (tokens, client metadata) stay on the server.
      response.json({
        ...result,
        messages: result.messages.map((record) => {
          const emojis = options.emojiStore?.resolve(record.message, record.extras);
          return {
            messageAt: record.messageAt,
            event: record.event,
            user: record.user,
            message: record.message,
            ...(emojis ? { emojis } : {})
          };
        })
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/emoji/:key", requireAuth, async (request, response, next) => {
    try {
      const file = await options.emojiStore?.file(request.params.key);
      if (!file) return response.status(404).json({ error: "이모티콘을 찾을 수 없습니다." });
      response.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      response.type(file.contentType);
      await pipeline(createReadStream(file.path), response);
    } catch (error) {
      next(error);
    }
  });

  const rebuilds = new Map<string, Promise<void>>();
  app.post("/api/analysis/rebuild", requireAuth, requireCsrf, async (request, response, next) => {
    try {
      const relative = assertPublicArchivePath(request.body?.path);
      let operation = rebuilds.get(relative);
      if (!operation) {
        operation = options.chatIndex.syncFile(relative, true);
        rebuilds.set(relative, operation);
      }
      try { await operation; }
      finally { if (rebuilds.get(relative) === operation) rebuilds.delete(relative); }
      response.json({ rebuilt: true });
    } catch (error) { next(error); }
  });

  app.post("/api/files/revalidate", requireAuth, requireCsrf, async (request, response, next) => {
    try {
      if (!options.archiveStore) throw new Error("압축 자료 관리가 활성화되지 않았습니다.");
      await options.archiveStore.revalidate(assertPublicArchivePath(request.body?.path));
      response.json({ verified: true });
    } catch (error) { next(error); }
  });

  app.get("/api/logs", requireAuth, async (request, response, next) => {
    try {
      response.json(await listLogs(options.logsDir, request.query.path || ""));
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/logs/timeline", requireAuth, async (request, response, next) => {
    try {
      const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
      response.json(await logTimeline(options.logsDir, {
        until: text(request.query.until),
        days: Number.parseInt(String(request.query.days || "1"), 10) || 1,
        category: text(request.query.category),
        level: text(request.query.level),
        query: text(request.query.q),
        includeRoutine: request.query.routine === "1",
        limit: 1000
      }));
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/logs/download", requireAuth, async (request, response, next) => {
    try {
      const filePath = await resolveExistingInside(options.logsDir, request.query.path);
      assertLogFile(filePath);
      if (!(await stat(filePath)).isFile()) throw new Error("파일이 아닙니다.");
      void options.logger.log("files", "info", "log_downloaded", "운영 로그를 다운로드했습니다.", {
        username: request.session.username,
        path: normalizeRelativePath(request.query.path)
      });
      response.download(filePath, path.basename(filePath));
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/logs/analysis", requireAuth, async (request, response, next) => {
    try {
      const offset = Math.max(0, Number.parseInt(String(request.query.offset || "0"), 10) || 0);
      const limit = Math.min(500, Math.max(1, Number.parseInt(String(request.query.limit || "200"), 10) || 200));
      response.json(await analyzeLog(options.logsDir, request.query.path, {
        level: typeof request.query.level === "string" ? request.query.level : undefined,
        query: typeof request.query.q === "string" ? request.query.q : undefined,
        offset,
        limit
      }));
    } catch (error) {
      next(error);
    }
  });

  app.use(express.static(options.publicDir, { index: "index.html", fallthrough: true }));
  app.get("*", (_, response) => response.sendFile(path.join(options.publicDir, "index.html")));
  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    if (response.headersSent) { response.destroy(error instanceof Error ? error : undefined); return; }
    const message = error instanceof Error ? error.message : "요청 처리 중 오류가 발생했습니다.";
    const status = (error as NodeJS.ErrnoException)?.code === "ENOENT" || message.includes("ENOENT") ? 404 : 400;
    void options.logger.log("system", "error", "request_failed", "웹 요청 처리에 실패했습니다.", {
      method: _request.method,
      path: _request.path,
      status,
      message
    });
    response.status(status).json({ error: clientErrorMessage(error) });
  });
  return app;
}
