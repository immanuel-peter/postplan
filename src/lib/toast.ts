import type { FastifyReply, FastifyRequest } from "fastify";
import { readCookie, serializeCookie, type RelyingParty } from "./admin-auth.js";

const confirmations = {
  draftDeleted: ["/", "Draft deleted."],
  assetDeleted: ["/assets", "Asset deleted."],
  keyRevoked: ["/settings/keys", "API key revoked."],
  passkeyAdded: ["/settings/security", "Passkey added."],
  passkeyRemoved: ["/settings/security", "Passkey removed."],
  sessionRevoked: ["/settings/security", "Session revoked."],
} as const;

function cookieName(rp: RelyingParty): string {
  return rp.secure ? "__Host-postplan_toast" : "postplan_toast";
}

// Carry success across a redirect without leaving a replayable message in the URL.
export function setToast(reply: FastifyReply, rp: RelyingParty, code: keyof typeof confirmations | `uploaded-${number}`): void {
  reply.header("Set-Cookie", serializeCookie(cookieName(rp), code, { maxAge: 30, secure: rp.secure }));
}

export function takeToast(request: FastifyRequest, reply: FastifyReply, rp: RelyingParty): void {
  const name = cookieName(rp);
  const code = readCookie(request.headers.cookie, name);
  if (!code) return;

  const path = request.routeOptions.url;
  const count = /^uploaded-([1-9]\d*)$/.exec(code)?.[1];
  if (count && path === "/assets" && Number.isSafeInteger(Number(count))) {
    reply.locals.toast = count === "1" ? "Asset uploaded." : `${count} assets uploaded.`;
  } else if (Object.hasOwn(confirmations, code)) {
    const [destination, message] = confirmations[code as keyof typeof confirmations];
    if (path !== destination) return;
    reply.locals.toast = message;
  } else {
    return;
  }
  reply.header("Set-Cookie", serializeCookie(name, "", { maxAge: 0, secure: rp.secure }));
}
