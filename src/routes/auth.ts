import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppDeps } from "../app.js";
import {
  CHALLENGE_TTL_MS,
  HANDOFF_TTL_MS,
  SESSION_TTL_MS,
  allowedOrigins,
  challengeCookieName,
  createRateLimiter,
  originAllowed,
  sessionCookieName,
  readCookie,
  relyingParty,
  serializeCookie,
  type RelyingParty,
} from "../lib/admin-auth.js";
import { dashboardHostConstraint, isDashboardHostKind } from "../lib/host.js";
import { sendError } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { renderQrSvg } from "../lib/qr.js";
import { formatStamp, isoStamp } from "../lib/time.js";
import { setToast, takeToast } from "../lib/toast.js";
import { hashToken, hashesEqual } from "../lib/tokens.js";
import {
  addCredential,
  consumeChallenge,
  consumeDeviceHandoff,
  createChallenge,
  createDeviceHandoff,
  createSession,
  enrollFirstCredential,
  enrollRecoveryCredential,
  findCredential,
  listCredentials,
  listSessions,
  markCredentialUsed,
  peekDeviceHandoff,
  removeCredential,
  revokeAllSessions,
  revokeSession,
  setupState,
  type ChallengeOperation,
} from "../services/admin.js";
import { readField } from "../lib/request.js";

/** Fresh WebAuthn user handle per enrollment so password managers never overwrite an existing key. */
function registrationUser(label?: string): { userID: Uint8Array<ArrayBuffer>; userName: string } {
  const trimmed = (label ?? "").trim().slice(0, 64);
  return {
    userID: new TextEncoder().encode(newId()),
    userName: trimmed === "" ? "admin" : trimmed,
  };
}

type IdParams = { id: string };
type TokenParams = { token: string };

const setupLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 });
const unlockLimiter = createRateLimiter({ limit: 30, windowMs: 15 * 60 * 1000 });
const handoffLimiter = createRateLimiter({ limit: 20, windowMs: 15 * 60 * 1000 });

function clientKey(request: FastifyRequest): string {
  return request.ip;
}

function noStore(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store");
  reply.header("X-Frame-Options", "DENY");
  reply.header("Content-Security-Policy", "frame-ancestors 'none'");
}

function safeNext(raw: string | undefined): string {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//")) {
    return "/";
  }
  return raw;
}

function setChallengeCookie(reply: FastifyReply, rp: RelyingParty, id: string): void {
  reply.header(
    "Set-Cookie",
    serializeCookie(challengeCookieName(rp), id, {
      maxAge: Math.floor(CHALLENGE_TTL_MS / 1000),
      secure: rp.secure,
    }),
  );
}

function clearCookie(name: string, secure: boolean): string {
  return serializeCookie(name, "", { maxAge: 0, secure });
}

function deviceLabel(userAgent: string | null): string {
  const ua = userAgent ?? "";
  const browser = /Firefox\//.test(ua)
    ? "Firefox"
    : /Edg\//.test(ua)
      ? "Edge"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Mac OS X/.test(ua)
      ? "macOS"
      : /Android/.test(ua)
        ? "Android"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "unknown";
  return `${browser} · ${os}`;
}

function expiresLabel(expiresAt: Date): string {
  const days = Math.max(0, Math.round((expiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000)));
  if (days === 0) {
    return "today";
  }
  return days === 1 ? "in 1 day" : `in ${String(days)} days`;
}

function problem(reply: FastifyReply, status: number, detail: string): FastifyReply {
  return reply.code(status).type("application/json").send({ error: detail });
}

export async function registerAuthRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const rp = relyingParty(deps.config);
  const origins = allowedOrigins(rp, deps.config.port);
  const dashboardOnly = { constraints: { host: dashboardHostConstraint(deps.config.baseDomain) } };
  const sessionCookie = sessionCookieName(rp);
  const challengeCookie = challengeCookieName(rp);

  function renderUnlock(
    reply: FastifyReply,
    extra: { error: string | null; next: string; recoverable: boolean },
  ): unknown {
    noStore(reply);
    return reply.view("auth/unlock", {
      title: "Unlock",
      error: extra.error,
      next: extra.next,
      recoverable: extra.recoverable,
    });
  }

  app.get("/unlock", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    const state = await setupState(deps.db);
    if (!state.closed) {
      if (deps.config.adminSetupSecret === null) {
        return reply.code(503).view("auth/unconfigured", { title: "Setup not configured" });
      }
      return reply.redirect("/setup");
    }
    if (request.adminSession) {
      return reply.redirect("/");
    }
    const next = safeNext((request.query as Record<string, string> | undefined)?.next);
    return renderUnlock(reply, {
      error: null,
      next,
      recoverable: deps.config.adminRecoverySecret !== null,
    });
  });

  app.get("/setup", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    noStore(reply);
    const state = await setupState(deps.db);
    if (!state.closed && deps.config.adminSetupSecret === null) {
      return reply.code(503).view("auth/unconfigured", { title: "Setup not configured" });
    }
    const mode = setupMode(state, deps);
    if (mode === null) {
      return reply.redirect("/unlock");
    }
    return reply.view("auth/setup", {
      title: mode === "recovery" ? "Recover access" : "Set up Postplan",
      mode,
      error: null,
    });
  });

  app.post("/setup", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    noStore(reply);
    if (!originAllowed(request.headers, origins)) {
      return reply.code(403).type("text/plain").send("bad origin");
    }
    const state = await setupState(deps.db);
    if (!state.closed && deps.config.adminSetupSecret === null) {
      return reply.code(503).view("auth/unconfigured", { title: "Setup not configured" });
    }
    const mode = setupMode(state, deps);
    if (mode === null) {
      return reply.redirect("/unlock");
    }
    if (!setupLimiter.check(clientKey(request))) {
      return reply.code(429).view("auth/setup", {
        title: "Set up Postplan",
        mode,
        error: "Too many attempts. Wait a few minutes and try again.",
      });
    }
    const supplied = readField(request.body, "secret");
    const expected =
      mode === "recovery" ? deps.config.adminRecoverySecret : deps.config.adminSetupSecret;
    if (
      supplied === null ||
      expected === null ||
      !hashesEqual(
        hashToken(supplied, deps.config.tokenPepper),
        hashToken(expected, deps.config.tokenPepper),
      )
    ) {
      return reply.code(400).view("auth/setup", {
        title: mode === "recovery" ? "Recover access" : "Set up Postplan",
        mode,
        error: "That secret didn't match.",
      });
    }

    const user = registrationUser();
    const options = await generateRegistrationOptions({
      rpName: rp.name,
      rpID: rp.id,
      userName: user.userName,
      userID: user.userID,
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    const operation: ChallengeOperation = mode === "recovery" ? "register_recovery" : "register_setup";
    const id = await createChallenge(
      deps.db,
      operation,
      options.challenge,
      mode === "recovery" ? hashToken(expected, deps.config.tokenPepper) : null,
    );
    setChallengeCookie(reply, rp, id);
    return reply.view("auth/enroll", {
      title: mode === "recovery" ? "Replace your passkeys" : "Add your passkey",
      mode,
      options: JSON.stringify(options),
    });
  });

  app.post("/auth/login/options", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    noStore(reply);
    if (!originAllowed(request.headers, origins)) {
      return problem(reply, 403, "bad origin");
    }
    if (!unlockLimiter.check(clientKey(request))) {
      return problem(reply, 429, "too many attempts");
    }
    const credentials = await listCredentials(deps.db);
    if (credentials.length === 0) {
      return problem(reply, 409, "no passkey enrolled");
    }
    // Every passkey is enrolled as a discoverable credential (`residentKey: "required"`). Omitting
    // `allowCredentials` avoids stale transport hints that break synced passkeys on iOS Safari and
    // suppress cross-device QR prompts in fresh browsers.
    const options = await generateAuthenticationOptions({
      rpID: rp.id,
      userVerification: "required",
    });
    const id = await createChallenge(deps.db, "authenticate", options.challenge);
    setChallengeCookie(reply, rp, id);
    return reply.send(options);
  });

  app.post("/auth/login/verify", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    noStore(reply);
    if (!originAllowed(request.headers, origins)) {
      return problem(reply, 403, "bad origin");
    }
    const challengeId = readCookie(request.headers.cookie, challengeCookie);
    if (challengeId === null) {
      return problem(reply, 400, "challenge expired");
    }
    const consumed = await consumeChallenge(deps.db, challengeId, "authenticate");
    if (consumed === null) {
      return problem(reply, 400, "challenge expired");
    }
    const expectedChallenge = consumed.challenge;
    const response = request.body as AuthenticationResponseJSON | undefined;
    if (!response || typeof response.id !== "string") {
      return problem(reply, 400, "malformed response");
    }
    const credential = await findCredential(deps.db, response.id);
    if (!credential) {
      return problem(reply, 401, "unknown passkey");
    }

    let verified = false;
    let newCounter = credential.counter;
    try {
      const result = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.id,
        requireUserVerification: true,
        credential: {
          id: credential.credentialId,
          publicKey: Buffer.from(credential.publicKey, "base64url"),
          counter: credential.counter,
          transports: credential.transports,
        },
      });
      verified = result.verified;
      newCounter = result.authenticationInfo.newCounter;
    } catch {
      verified = false;
    }
    if (!verified) {
      return problem(reply, 401, "verification failed");
    }

    await markCredentialUsed(deps.db, credential.id, newCounter);
    const session = await createSession({
      db: deps.db,
      pepper: deps.config.tokenPepper,
      userAgent: request.headers["user-agent"] ?? null,
    });
    reply.header("Set-Cookie", [
      clearCookie(challengeCookie, rp.secure),
      serializeCookie(sessionCookie, session.token, {
        maxAge: Math.floor(SESSION_TTL_MS / 1000),
        secure: rp.secure,
      }),
    ]);
    return reply.send({ ok: true });
  });

  app.post("/auth/register/options", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    noStore(reply);
    if (!originAllowed(request.headers, origins)) {
      return problem(reply, 403, "bad origin");
    }
    if (!request.adminSession) {
      return problem(reply, 401, "locked");
    }
    if (readField(request.body, "_csrf") !== request.adminCsrf) {
      return problem(reply, 403, "bad csrf");
    }
    const label = readField(request.body, "name") ?? undefined;
    const user = registrationUser(label || "Passkey");
    const options = await generateRegistrationOptions({
      rpName: rp.name,
      rpID: rp.id,
      userName: user.userName,
      userID: user.userID,
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    const id = await createChallenge(deps.db, "register_add", options.challenge);
    setChallengeCookie(reply, rp, id);
    return reply.send(options);
  });

  app.post("/auth/register/verify", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    noStore(reply);
    if (!originAllowed(request.headers, origins)) {
      return problem(reply, 403, "bad origin");
    }
    const challengeId = readCookie(request.headers.cookie, challengeCookie);
    if (challengeId === null) {
      return problem(reply, 400, "challenge expired");
    }
    const body = request.body as
      | { credential?: RegistrationResponseJSON; name?: string; _csrf?: string }
      | undefined;
    const response = body?.credential;
    if (!response || typeof response.id !== "string") {
      return problem(reply, 400, "malformed response");
    }
    const name = body?.name?.trim() ?? "";

    const operation = await resolveRegisterOperation(deps, challengeId);
    if (operation === null) {
      return problem(reply, 400, "challenge expired");
    }
    if (operation.operation === "register_add") {
      if (!request.adminSession) {
        return problem(reply, 401, "locked");
      }
      if (body?._csrf !== request.adminCsrf) {
        return problem(reply, 403, "bad csrf");
      }
    }

    let credentialId: string;
    let publicKey: string;
    let counter: number;
    let transports: string[];
    try {
      const result = await verifyRegistrationResponse({
        response,
        expectedChallenge: operation.challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.id,
        requireUserVerification: true,
      });
      if (!result.verified) {
        return problem(reply, 400, "verification failed");
      }
      credentialId = result.registrationInfo.credential.id;
      publicKey = Buffer.from(result.registrationInfo.credential.publicKey).toString("base64url");
      counter = result.registrationInfo.credential.counter;
      transports = result.registrationInfo.credential.transports ?? [];
    } catch {
      return problem(reply, 400, "verification failed");
    }

    const record = { credentialId, publicKey, counter, transports, name: name === "" ? "Passkey" : name };
    if (operation.operation === "register_setup") {
      const created = await enrollFirstCredential(deps.db, record);
      if (!created) {
        return problem(reply, 409, "setup already completed");
      }
    } else if (operation.operation === "register_recovery") {
      const recoverySecret = deps.config.adminRecoverySecret;
      if (recoverySecret === null || operation.secretHash === null) {
        return problem(reply, 409, "recovery not available");
      }
      // Reject a challenge authorized by a secret that has since been rotated, so enrollment can
      // never consume a secret this browser never proved.
      if (!hashesEqual(operation.secretHash, hashToken(recoverySecret, deps.config.tokenPepper))) {
        return problem(reply, 409, "recovery secret rotated");
      }
      const created = await enrollRecoveryCredential(deps.db, {
        ...record,
        authorizedHash: operation.secretHash,
      });
      if (!created) {
        return problem(reply, 409, "recovery secret already used");
      }
    } else {
      await addCredential(deps.db, record);
      setToast(reply, rp, "passkeyAdded");
      reply.header("Set-Cookie", clearCookie(challengeCookie, rp.secure));
      return reply.send({ ok: true });
    }

    const session = await createSession({
      db: deps.db,
      pepper: deps.config.tokenPepper,
      userAgent: request.headers["user-agent"] ?? null,
    });
    reply.header("Set-Cookie", [
      clearCookie(challengeCookie, rp.secure),
      serializeCookie(sessionCookie, session.token, {
        maxAge: Math.floor(SESSION_TTL_MS / 1000),
        secure: rp.secure,
      }),
    ]);
    return reply.send({ ok: true });
  });

  app.post("/lock", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    if (request.adminSession) {
      await revokeSession(deps.db, request.adminSession.id);
    }
    reply.header("Set-Cookie", clearCookie(sessionCookie, rp.secure));
    return reply.redirect("/unlock");
  });

  app.get("/security", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    return reply.redirect("/settings/security", 301);
  });

  app.get("/settings/security", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    noStore(reply);
    takeToast(request, reply, rp);
    return reply.view("settings/security", await securityViewModel(deps, request));
  });

  app.post<{ Params: IdParams }>(
    "/settings/security/passkeys/:id/delete",
    dashboardOnly,
    async (request, reply) => {
      if (!isDashboardHostKind(request.hostKind.kind)) {
        return;
      }
      const removed = await removeCredential(deps.db, request.params.id);
      if (removed === "not_found") {
        return sendError(request, reply, 404);
      }
      if (removed === "last_credential") {
        noStore(reply);
        return reply.code(409).view("settings/security", {
          ...(await securityViewModel(deps, request)),
          error: "That is your only passkey. Add another one before removing it.",
        });
      }
      setToast(reply, rp, "passkeyRemoved");
      return reply.redirect("/settings/security");
    },
  );

  app.post<{ Params: IdParams }>(
    "/settings/security/sessions/:id/revoke",
    dashboardOnly,
    async (request, reply) => {
      if (!isDashboardHostKind(request.hostKind.kind)) {
        return;
      }
      const revoked = await revokeSession(deps.db, request.params.id);
      if (request.adminSession?.id === request.params.id) {
        reply.header("Set-Cookie", clearCookie(sessionCookie, rp.secure));
        return reply.redirect("/unlock");
      }
      if (revoked) setToast(reply, rp, "sessionRevoked");
      return reply.redirect("/settings/security");
    },
  );

  app.post("/settings/security/sessions/revoke-all", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    await revokeAllSessions(deps.db);
    reply.header("Set-Cookie", clearCookie(sessionCookie, rp.secure));
    return reply.redirect("/unlock");
  });

  app.post("/settings/security/handoff", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    noStore(reply);
    if (!handoffLimiter.check(clientKey(request))) {
      return reply.code(429).view("settings/security", {
        ...(await securityViewModel(deps, request)),
        error: "Too many sign-in links created. Wait a few minutes and try again.",
      });
    }
    const { token, expiresAt } = await createDeviceHandoff(deps.db, deps.config.tokenPepper);
    const url = `${rp.origin}/unlock/handoff/${token}`;
    return reply.view("settings/security", {
      ...(await securityViewModel(deps, request)),
      handoff: {
        url,
        qrSvg: renderQrSvg(url),
        expiresAtIso: isoStamp(expiresAt),
        ttlSeconds: Math.floor(HANDOFF_TTL_MS / 1000),
      },
    });
  });

  app.get<{ Params: TokenParams }>("/unlock/handoff/:token", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    noStore(reply);
    reply.header("Referrer-Policy", "same-origin");
    if (request.adminSession) {
      return reply.redirect("/");
    }
    if (!unlockLimiter.check(clientKey(request))) {
      return reply.code(429).view("auth/handoff", {
        title: "Too many attempts",
        valid: false,
        token: null,
        error: "Too many attempts. Wait a few minutes and try again.",
        sameOriginReferrer: true,
      });
    }
    const valid = await peekDeviceHandoff(deps.db, deps.config.tokenPepper, request.params.token);
    return reply.code(valid ? 200 : 410).view("auth/handoff", {
      title: valid ? "Unlock this browser" : "Link expired",
      valid,
      token: valid ? request.params.token : null,
      error: null,
      sameOriginReferrer: true,
    });
  });

  app.post<{ Params: TokenParams }>("/unlock/handoff/:token", dashboardOnly, async (request, reply) => {
    if (!isDashboardHostKind(request.hostKind.kind)) {
      return;
    }
    noStore(reply);
    reply.header("Referrer-Policy", "same-origin");
    if (!originAllowed(request.headers, origins)) {
      return reply.code(403).type("text/plain").send("bad origin");
    }
    if (!unlockLimiter.check(clientKey(request))) {
      return reply.code(429).view("auth/handoff", {
        title: "Too many attempts",
        valid: false,
        token: null,
        error: "Too many attempts. Wait a few minutes and try again.",
        sameOriginReferrer: true,
      });
    }
    const consumed = await consumeDeviceHandoff(deps.db, deps.config.tokenPepper, request.params.token);
    if (!consumed) {
      return reply.code(410).view("auth/handoff", {
        title: "Link expired",
        valid: false,
        token: null,
        error: null,
        sameOriginReferrer: true,
      });
    }
    const session = await createSession({
      db: deps.db,
      pepper: deps.config.tokenPepper,
      userAgent: request.headers["user-agent"] ?? null,
    });
    reply.header(
      "Set-Cookie",
      serializeCookie(sessionCookie, session.token, {
        maxAge: Math.floor(SESSION_TTL_MS / 1000),
        secure: rp.secure,
      }),
    );
    return reply.redirect("/");
  });

}

async function securityViewModel(
  deps: AppDeps,
  request: FastifyRequest,
): Promise<Record<string, unknown>> {
  const [credentials, sessions] = await Promise.all([
    listCredentials(deps.db),
    listSessions(deps.db),
  ]);
  return {
    title: "Security",
    active: "settings",
    tab: "security",
    csrf: request.adminCsrf,
    error: null,
    handoff: null,
    // The last passkey cannot be removed, so the page does not offer it.
    removable: credentials.length > 1,
    passkeys: credentials.map((credential) => ({
      id: credential.id,
      name: credential.name,
      createdLabel: formatStamp(credential.createdAt),
      createdIso: isoStamp(credential.createdAt),
      lastUsedLabel: formatStamp(credential.lastUsedAt),
      lastUsedIso: isoStamp(credential.lastUsedAt),
    })),
    sessions: sessions.map((session) => ({
      id: session.id,
      label: deviceLabel(session.userAgent),
      current: session.id === request.adminSession?.id,
      expiresLabel: expiresLabel(session.expiresAt),
      expiresIso: isoStamp(session.expiresAt),
    })),
  };
}

function setupMode(
  state: { closed: boolean; recoveryConsumedHash: string | null },
  deps: AppDeps,
): "setup" | "recovery" | null {
  if (!state.closed) {
    return deps.config.adminSetupSecret === null ? null : "setup";
  }
  const recovery = deps.config.adminRecoverySecret;
  if (recovery === null) {
    return null;
  }
  const hash = hashToken(recovery, deps.config.tokenPepper);
  if (state.recoveryConsumedHash !== null && hashesEqual(state.recoveryConsumedHash, hash)) {
    return null;
  }
  return "recovery";
}

async function resolveRegisterOperation(
  deps: AppDeps,
  challengeId: string,
): Promise<{ operation: ChallengeOperation; challenge: string; secretHash: string | null } | null> {
  for (const operation of ["register_setup", "register_recovery", "register_add"] as const) {
    const consumed = await consumeChallenge(deps.db, challengeId, operation);
    if (consumed !== null) {
      return { operation, ...consumed };
    }
  }
  return null;
}
