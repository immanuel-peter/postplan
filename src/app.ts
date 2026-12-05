import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import formbody from "@fastify/formbody";
import multipart from "@fastify/multipart";
import swagger from "@fastify/swagger";
import view from "@fastify/view";
import { Eta } from "eta";
import Fastify from "fastify";
import { ulid } from "ulid";
import type { S3Client } from "@aws-sdk/client-s3";
import type { AppConfig } from "./config.js";
import type { Database } from "./db/client.js";
import { relyingParty } from "./lib/admin-auth.js";
import { registerAdminGuard } from "./lib/admin-guard.js";
import { registerErrorHandlers } from "./lib/errors.js";
import { sha256Hex } from "./lib/hash.js";
import { classifyHost, dashboardHostConstraint } from "./lib/host.js";
import { CURRENT_CACHE_CONTROL, IMMUTABLE_CACHE_CONTROL } from "./lib/csp.js";
import { MAX_HTML_BYTES } from "./lib/html.js";
import { readTheme, themeCookieName } from "./lib/theme.js";
import { registerApiRoutes } from "./routes/api.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerAssetPublicRoutes } from "./routes/assets-public.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerPublicRoutes } from "./routes/public.js";
import { MAX_ASSET_BYTES, type AssetUrls } from "./services/assets.js";
import type { DraftUrls } from "./services/drafts.js";
import type { SessionRecord } from "./services/admin.js";
import type { TokenRecord } from "./services/types.js";

export type AppDeps = {
  config: AppConfig;
  db: Database;
  s3: S3Client;
  urls: DraftUrls;
  assetUrls: AssetUrls;
  migrationVersion: string;
};

declare module "fastify" {
  interface FastifyRequest {
    hostKind: ReturnType<typeof classifyHost>;
    apiToken: TokenRecord | null;
    adminSession: SessionRecord | null;
    adminCsrf: string | null;
  }
  interface FastifyReply {
    /** Merged into every `reply.view` by @fastify/view, which leaves it untyped. */
    locals: Record<string, unknown>;
  }
}

const here = dirname(fileURLToPath(import.meta.url));

type StaticFile = { body: Buffer; type: string; version: string };

const STATIC_TYPES: Array<[string, string]> = [
  ["app.css", "text/css; charset=utf-8"],
  ["webauthn.js", "text/javascript; charset=utf-8"],
  ["localtime.js", "text/javascript; charset=utf-8"],
  ["table-search.js", "text/javascript; charset=utf-8"],
  ["favicon.svg", "image/svg+xml"],
  ["favicon.ico", "image/x-icon"],
  ["apple-touch-icon.png", "image/png"],
  ["icon-192.png", "image/png"],
  ["icon-512.png", "image/png"],
  ["icon-maskable-512.png", "image/png"],
  ["offline.html", "text/html; charset=utf-8"],
];

export async function buildApp(deps: AppDeps) {
  const app = Fastify({
    logger: true,
    trustProxy: true,
    bodyLimit: MAX_HTML_BYTES + 1024 * 1024,
    // Never trust a client-sent id: it ends up in logs and error bodies.
    requestIdHeader: false,
    genReqId: () => `req_${ulid()}`,
  });

  app.decorateRequest("hostKind", null);
  app.decorateRequest("apiToken", null);
  app.decorateRequest("adminSession", null);
  app.decorateRequest("adminCsrf", null);

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Postplan API",
        version: "1.0.0",
        description: "Single-tenant HTML Draft publishing API",
      },
      servers: [{ url: "/" }],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "Token",
          },
        },
      },
    },
  });

  await app.register(formbody);
  await app.register(multipart, {
    limits: {
      fileSize: MAX_ASSET_BYTES,
      files: 1,
      fields: 16,
    },
    throwFileSizeLimit: true,
  });

  const staticFiles = new Map<string, StaticFile>();
  for (const [name, type] of STATIC_TYPES) {
    const body = readFileSync(join(here, "public", name));
    staticFiles.set(name, { body, type, version: sha256Hex(body).slice(0, 12) });
  }
  function staticFile(name: string): StaticFile {
    const file = staticFiles.get(name);
    if (!file) {
      throw new Error(`unknown static file ${name}`);
    }
    return file;
  }
  function staticUrl(name: string): string {
    return `/static/${name}?v=${staticFile(name).version}`;
  }
  const viewsDir = join(here, "views");
  const eta = new Eta({ views: viewsDir, cache: deps.config.nodeEnv === "production" });
  function renderEta(filename: string, data: Record<string, unknown>): string {
    const normalized = filename.replaceAll("\\", "/");
    const fromViews = normalized.includes("/views/")
      ? (normalized.split("/views/").pop() ?? normalized)
      : normalized;
    const name = fromViews.replace(/\.eta$/, "");
    return eta.render(name, data);
  }
  await app.register(view, {
    engine: {
      eta: {
        configure() {
          return undefined;
        },
        render: renderEta,
        renderAsync(filename: string, data: Record<string, unknown>) {
          return Promise.resolve(renderEta(filename, data));
        },
        renderString(template: string, data: Record<string, unknown>) {
          return eta.renderString(template, data);
        },
        renderStringAsync(template: string, data: Record<string, unknown>) {
          return eta.renderStringAsync(template, data);
        },
      },
    },
    root: viewsDir,
    viewExt: "eta",
    propertyName: "view",
    defaultContext: { staticUrl },
  });

  registerErrorHandlers(app);

  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-Request-Id", request.id);
    request.hostKind = classifyHost(request.headers.host, deps.config.baseDomain);
    const path = request.url.split("?")[0] ?? "";
    if (path === "/healthz" || path === "/readyz") {
      return;
    }
    if (request.hostKind.kind === "reject") {
      return reply.code(404).type("text/plain").send("not found");
    }
  });

  const themeCookie = themeCookieName(relyingParty(deps.config));
  app.addHook("onRequest", async (request, reply) => {
    reply.locals = { ...reply.locals, theme: readTheme(request.headers.cookie, themeCookie) };
  });

  registerAdminGuard(app, deps);

  registerHealthRoutes(app, deps);
  await registerApiRoutes(app, deps);
  await registerAuthRoutes(app, deps);
  await registerPublicRoutes(app, deps);
  await registerAssetPublicRoutes(app, deps);
  await registerDashboardRoutes(app, deps);

  app.get("/openapi.json", async (_request, reply) => {
    return reply.type("application/json").send(app.swagger());
  });

  for (const [name, file] of staticFiles) {
    app.get(`/static/${name}`, async (request, reply) => {
      const { v } = request.query as { v?: string };
      return reply
        .type(file.type)
        .header("Cache-Control", v === file.version ? IMMUTABLE_CACHE_CONTROL : CURRENT_CACHE_CONTROL)
        .send(file.body);
    });
  }
  app.get("/favicon.ico", async (_request, reply) => {
    return reply.type("image/x-icon").header("Cache-Control", CURRENT_CACHE_CONTROL).send(staticFile("favicon.ico").body);
  });

  const dashboardOnly = { constraints: { host: dashboardHostConstraint(deps.config.baseDomain) } };
  const manifest = readFileSync(join(here, "public", "manifest.webmanifest"), "utf8").replace(/"\/static\/([^"]+)"/g, (_match, name: string) => `"${staticUrl(name)}"`);
  app.get("/manifest.webmanifest", dashboardOnly, async (_request, reply) => {
    return reply.type("application/manifest+json; charset=utf-8").header("Cache-Control", CURRENT_CACHE_CONTROL).send(manifest);
  });

  const serviceWorker = readFileSync(join(here, "public", "sw.js"), "utf8").replace("__OFFLINE_VERSION__", staticFile("offline.html").version);
  app.get("/sw.js", dashboardOnly, async (_request, reply) => {
    return reply.type("text/javascript; charset=utf-8").header("Cache-Control", "no-cache").send(serviceWorker);
  });

  return app;
}
