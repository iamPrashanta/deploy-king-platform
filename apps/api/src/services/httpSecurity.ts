import type { NextFunction, Request, Response } from "express";
import type { CorsOptions } from "cors";
import { PUBLIC_API_URL, TLS_ENABLED } from "../config";
import { desktopModeOn } from "./desktopKey";

/**
 * The API's HTTP surface. Browsers reach the API through the panel (same address), so the API needs no
 * cross-site access: before, it answered any site's request with "allowed" (origin: true, credentials).
 * Sign-in is a bearer token, not a cookie, so that was not an open door, but there is no reason for it.
 *   CORS_ORIGINS   extra addresses allowed to call the API from a browser, comma separated
 * On Deploy King Desktop the app's own window calls the API from its own origin: allowed as before.
 */
export function corsOptions(env: NodeJS.ProcessEnv = process.env): CorsOptions {
  if (desktopModeOn(env)) return { origin: true, credentials: true };
  const allowed = new Set(
    [PUBLIC_API_URL, ...(env.CORS_ORIGINS || "").split(",")]
      .map((o) => o.trim().replace(/\/+$/, ""))
      .filter((o) => /^https?:\/\/[^\s/]+$/i.test(o))
      .map((o) => o.toLowerCase())
  );
  return { origin: (origin, cb) => cb(null, !!origin && allowed.has(origin.toLowerCase())), credentials: false };
}

/** Headers on every answer of the API: no sniffing, no framing, no referrer, HSTS when HTTPS is on. */
export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  if (TLS_ENABLED && process.env.NODE_ENV === "production") res.setHeader("Strict-Transport-Security", "max-age=31536000");
  next();
}

/** Last error handler: the details go to the log, never to the caller (they can name files, queries, hosts). */
export function safeErrorHandler(err: any, _req: Request, res: Response, _next: NextFunction) {
  console.error("[Express Error]:", err);
  if (res.headersSent) return;
  if (err?.type === "entity.too.large") return void res.status(413).json({ error: "The request is too large." });
  if (err?.type === "entity.parse.failed") return void res.status(400).json({ error: "The request body is not valid JSON." });
  res.status(500).json({ error: "Internal Server Error", message: "Something went wrong on the server. The details are in its log." });
}
