import crypto from "node:crypto";
import os from "node:os";
import { controlLink, saveControlLink } from "./controlLink";
import { controlConfig, controlMe, controlRequest, controlSource, insecureControlUrl, registerServer, serverControlOn, serverWording, type ControlConfig } from "./serverControl";

/**
 * Settings → Control server in the panel: link this server to a Deploy King control server with an
 * access token (or a free trial by email code), see how the link is, replace the token, unlink.
 * No terminal and no restart: the link is kept by controlLink.ts and used from the next request on.
 *
 * Every function throws ControlPanelError with a sentence the panel shows as it is.
 */
export class ControlPanelError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const TOKEN_SHAPE = /^dkc_[0-9A-Za-z]{40}$/;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ControlStatus {
  state: "not_linked" | "linked" | "problem";
  /** Where the link comes from: set in the panel, or by the installer (.env). */
  source: "panel" | "installer" | null;
  url: string | null;
  insecure: boolean;
  server: { id: string | null; name: string };
  account: { email: string; name: string; plan: string; trial: { status: string; daysLeft: number; endsAt: string } | null } | null;
  problem: { code: string; message: string } | null;
  linkedAt: string | null;
}

const serverName = () => (process.env.DK_SERVER_NAME || os.hostname() || "server").trim().slice(0, 100);

/** How the link is now: asks the control server (GET /v1/me) when there is one. */
export async function controlStatus(): Promise<ControlStatus> {
  const source = controlSource();
  const link = controlLink();
  const base: ControlStatus = {
    state: "not_linked",
    source,
    url: null,
    insecure: false,
    server: { id: process.env.DK_SERVER_ID || (link?.state === "linked" ? (link.serverId ?? null) : null), name: serverName() },
    account: null,
    problem: null,
    linkedAt: link?.state === "linked" ? link.linkedAt : null,
  };
  if (!serverControlOn()) return base;
  const cfg = controlConfig();
  if ("error" in cfg) return { ...base, state: "problem", url: (link?.state === "linked" ? link.url : process.env.CONTROL_SERVER_URL) || null, problem: { code: "control_not_configured", message: `The link is not set up correctly: ${cfg.error}.` } };
  const withUrl = { ...base, url: cfg.url, insecure: insecureControlUrl(cfg.url), server: { id: cfg.device, name: cfg.name } };
  const me = await controlMe(cfg);
  if (me.ok === false) return { ...withUrl, state: "problem", problem: { code: me.code, message: me.message } };
  const a = me.data.account;
  const account = { email: a.email, name: a.name, plan: me.data.plan.name, trial: me.data.trial ? { status: me.data.trial.status, daysLeft: me.data.trial.daysLeft, endsAt: me.data.trial.endsAt } : null };
  if (a.status === "blocked") return { ...withUrl, state: "problem", account, problem: { code: "account_blocked", message: `The account ${a.email} is blocked in the admin portal, so deploys and changes are refused. Ask your admin.` } };
  return { ...withUrl, state: "linked", account };
}

/** The address, checked: https, or http only when the admin allowed it on purpose (or it is this machine). */
function checkedUrl(raw: string, allowInsecure: boolean): string {
  const url = String(raw ?? "").trim().replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ControlPanelError("url_invalid", "Type the address of the control server, like https://control.example.com.");
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.search || u.hash) throw new ControlPanelError("url_invalid", "Type the address of the control server, like https://control.example.com.");
  if (insecureControlUrl(url) && !allowInsecure) {
    throw new ControlPanelError("url_insecure", "This address is http://, so the server's token would cross the network in clear text. Use https://, or tick “I understand, allow http” for a test between servers you trust.");
  }
  return url;
}

function deviceId(): string {
  const link = controlLink();
  return process.env.DK_SERVER_ID || (link?.state === "linked" ? link.serverId : undefined) || `srv-${crypto.randomBytes(10).toString("hex")}`;
}

/**
 * Tests the token (GET /v1/me), registers this server (POST /v1/devices), then keeps the link. Nothing
 * is kept when any step says no.
 */
export async function linkControl(input: { url: string; token: string; allowInsecure: boolean; device?: string }, userId: string | null): Promise<ControlStatus> {
  const url = checkedUrl(input.url, input.allowInsecure);
  const token = String(input.token ?? "").trim();
  if (!TOKEN_SHAPE.test(token)) throw new ControlPanelError("token_format", "That is not a token from the admin portal. It starts with dkc_ and has 40 letters and digits after it.");
  const version = (process.env.DK_VERSION || "").trim().slice(0, 40);
  const me = await controlRequest<{ account: { email: string; status: string } }>(url, "GET", "/v1/me", undefined, token, version);
  if (me.ok === false) {
    if (me.code === "control_unreachable") throw new ControlPanelError(me.code, `The control server at ${url} could not be reached. Check the address and try again.`);
    throw new ControlPanelError(me.code, me.code === "token_invalid" ? "The control server does not accept this token. Ask your admin for a new one." : me.message);
  }
  if (me.data?.account?.status === "blocked") throw new ControlPanelError("account_blocked", `The account ${me.data.account.email} is blocked in the admin portal. Ask your admin.`);
  const id = input.device ?? deviceId();
  const cfg: ControlConfig = { url, token, device: id, name: serverName(), version };
  const reg = await registerServer(cfg);
  if (reg.ok === false) throw new ControlPanelError(reg.code, serverWording(reg.code, reg.message));
  await saveControlLink({ state: "linked", url, token, allowInsecure: insecureControlUrl(url) && input.allowInsecure, linkedAt: new Date().toISOString(), linkedBy: userId, serverId: id, email: me.data.account.email }, userId);
  return controlStatus();
}

/** Free trial, step 1: the control server sends a 6-digit code to the email (or gives it to its admin). */
export async function startControlTrial(input: { url: string; email: string; allowInsecure: boolean }): Promise<{ delivery: "email" | "admin"; message: string }> {
  const url = checkedUrl(input.url, input.allowInsecure);
  const email = String(input.email ?? "").trim();
  if (!EMAIL_SHAPE.test(email) || email.length > 200) throw new ControlPanelError("email_format", "Type your email address, like you@example.com.");
  const body = { email, deviceId: deviceId(), deviceName: serverName(), os: `linux server (${os.release()})`.slice(0, 100), appVersion: (process.env.DK_VERSION || "").trim().slice(0, 40), kind: "server" };
  const r = await controlRequest<{ delivery: "email" | "admin"; message: string }>(url, "POST", "/v1/signup/start", body, null);
  if (r.ok === false) throw new ControlPanelError(r.code, r.code === "control_unreachable" ? `The control server at ${url} could not be reached. Check the address and try again.` : r.message);
  rememberTrialDevice(url, email, body.deviceId);
  return { delivery: r.data.delivery === "admin" ? "admin" : "email", message: r.data.message };
}

/** Free trial, step 2: the code gives a token; the server is linked with it. */
export async function verifyControlTrial(input: { url: string; email: string; code: string; allowInsecure: boolean }, userId: string | null): Promise<ControlStatus> {
  const url = checkedUrl(input.url, input.allowInsecure);
  const email = String(input.email ?? "").trim();
  const code = String(input.code ?? "").replace(/[\s-]/g, "");
  if (!/^\d{6}$/.test(code)) throw new ControlPanelError("code_format", "The code is 6 digits.");
  const id = trialDevice(url, email) ?? deviceId();
  const r = await controlRequest<{ token: string }>(url, "POST", "/v1/signup/verify", { email, code, deviceId: id }, null);
  if (r.ok === false) throw new ControlPanelError(r.code, r.message);
  if (!TOKEN_SHAPE.test(r.data?.token ?? "")) throw new ControlPanelError("control_unreachable", "The control server answered without a token. Try again.");
  // The device id the code was made for is the one the link keeps.
  pendingDevice = null;
  return linkControl({ url, token: r.data.token, allowInsecure: input.allowInsecure, device: id }, userId);
}

/** Unlinks: deploys and changes no longer ask the control server (also when the .env says otherwise). */
export async function unlinkControl(userId: string | null): Promise<ControlStatus> {
  await saveControlLink({ state: "off", unlinkedAt: new Date().toISOString(), unlinkedBy: userId }, userId);
  return controlStatus();
}

// A server linked only in the panel has no DK_SERVER_ID: the id sent with the trial code is kept until
// the code is typed, so the token and the device are the same pair.
let pendingDevice: { url: string; email: string; id: string } | null = null;
function rememberTrialDevice(url: string, email: string, id: string) {
  pendingDevice = { url, email: email.toLowerCase(), id };
}
function trialDevice(url: string, email: string): string | null {
  return pendingDevice && pendingDevice.url === url && pendingDevice.email === email.toLowerCase() ? pendingDevice.id : null;
}
