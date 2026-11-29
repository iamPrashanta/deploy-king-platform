import { NextResponse } from "next/server";

/**
 * The panel's own HTTPS address, when the server has a domain (the installer's --domain sets it).
 * The sign-in page asks for it while it is opened over plain http, to send people to the encrypted
 * address instead. Public on purpose: it is the same address the installer prints.
 */
export const dynamic = "force-dynamic";

export function GET() {
  const url = (process.env.DK_PANEL_HTTPS_URL || "").trim().replace(/\/+$/, "");
  return NextResponse.json({ https: /^https:\/\/[^\s/]+$/.test(url) ? url : null }, { headers: { "cache-control": "no-store" } });
}
