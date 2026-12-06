import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppDeps } from "../app.js";
import { problem, sendProblem } from "./problems.js";
import type { Scope } from "./tokens.js";
import { authenticateToken, hasScope } from "../services/tokens.js";
import type { TokenRecord } from "../services/types.js";

export async function requireToken(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AppDeps,
  scope: Scope,
): Promise<TokenRecord | null> {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    sendProblem(reply, problem(401, "Unauthorized", "missing bearer token"));
    return null;
  }
  const token = header.slice("Bearer ".length).trim();
  const record = await authenticateToken({
    db: deps.db,
    pepper: deps.config.tokenPepper,
    token,
  });
  if (!record) {
    sendProblem(reply, problem(401, "Unauthorized", "invalid token"));
    return null;
  }
  if (!hasScope(record, scope)) {
    sendProblem(reply, problem(403, "Forbidden", `missing scope ${scope}`));
    return null;
  }
  request.apiToken = record;
  return record;
}
