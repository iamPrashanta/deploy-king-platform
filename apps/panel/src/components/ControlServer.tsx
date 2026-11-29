"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle2, Eye, EyeOff, Link2, Mail, RefreshCw, ShieldCheck, Unlink, XCircle } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/utils/trpc";
import { Dialog, Skeleton, Spinner, cx, errMsg } from "@/components/ui";

/**
 * Settings → Control server (admins only). Links this server to a Deploy King control server, so every
 * deploy and change is approved there first: paste an access token from the admin portal, or start a
 * free trial with an email code. Replace the token, or unlink. No terminal, no restart.
 */
type Status = {
  state: "not_linked" | "linked" | "problem";
  source: "panel" | "installer" | null;
  url: string | null;
  insecure: boolean;
  server: { id: string | null; name: string };
  account: { email: string; name: string; plan: string; trial: { status: string; daysLeft: number; endsAt: string } | null } | null;
  problem: { code: string; message: string } | null;
  linkedAt: string | null;
};

const isHttp = (url: string) => /^http:\/\//i.test(url.trim()) && !/^http:\/\/(localhost|127\.[0-9.]+|\[::1\])(:|\/|$)/i.test(url.trim());

export function ControlServerSettings() {
  const utils = trpc.useContext();
  const q = trpc.control.status.useQuery(undefined, { retry: false, staleTime: 0 });
  const [form, setForm] = useState<"token" | "trial" | null>(null);
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const s = q.data as Status | undefined;
  const done = (data: Status) => {
    utils.control.status.setData(undefined, data as any);
    setForm(null);
  };

  if (q.error) return <div className="notice">Only admins can link this server to a control server.</div>;
  if (!s) return <Skeleton h={220} />;
  const linked = s.state !== "not_linked";

  return (
    <div className="stack" style={{ gap: 14 }} data-testid="control-server">
      <div className={cx("notice", s.state === "linked" ? "ok" : s.state === "problem" ? "bad" : "")}>
        {s.state === "linked" ? <CheckCircle2 size={16} className="ok-text" /> : s.state === "problem" ? <XCircle size={16} className="bad-text" /> : <Link2 size={16} />}
        <div className="grow">
          <div className="strong">
            {s.state === "linked" ? `Linked to ${s.url}` : s.state === "problem" ? "The link to the control server has a problem" : "Not linked"}
          </div>
          <div className="muted small">
            {s.state === "linked" && s.account
              ? `As ${s.account.email}, ${s.account.plan} plan${s.account.trial?.status === "active" ? ` · free trial, ${s.account.trial.daysLeft === 1 ? "1 day" : `${s.account.trial.daysLeft} days`} left` : ""}. Every deploy and change is approved by the control server first.`
              : s.state === "problem"
                ? s.problem?.message
                : "Deploys and changes on this server need no approval. Link it to a Deploy King control server to have them approved there first."}
          </div>
        </div>
        <button className="btn btn-sm" onClick={() => q.refetch()} disabled={q.isFetching} aria-label="Check again">
          <RefreshCw size={13} className={q.isFetching ? "spin" : ""} /> Check again
        </button>
      </div>

      {linked && (
        <div className="card">
          <div className="card-head">
            <ShieldCheck size={15} />
            <h3>This server</h3>
          </div>
          <div className="card-body stack" style={{ gap: 10 }}>
            <dl className="kv small" style={{ display: "grid", gridTemplateColumns: "160px 1fr", gap: "6px 12px", margin: 0 }}>
              <dt className="muted">Control server</dt>
              <dd className="mono" style={{ margin: 0 }}>{s.url ?? "—"}</dd>
              <dt className="muted">Account</dt>
              <dd style={{ margin: 0 }}>{s.account ? `${s.account.email} · ${s.account.plan} plan` : "—"}</dd>
              <dt className="muted">Name in the portal</dt>
              <dd style={{ margin: 0 }}>
                {s.server.name} <span className="mono muted">({s.server.id ?? "no id yet"})</span>
              </dd>
              <dt className="muted">Set by</dt>
              <dd style={{ margin: 0 }}>{s.source === "installer" ? "The installer (--control-url and --control-token)" : "This page"}</dd>
            </dl>
            {s.insecure && (
              <div className="hint warn-text">
                <AlertTriangle size={12} style={{ verticalAlign: -1 }} /> The address is http://: this server's token crosses the network in clear text.
              </div>
            )}
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <button className="btn btn-sm" onClick={() => setForm("token")}>Replace token</button>
              <button className="btn btn-sm btn-ghost btn-danger" onClick={() => setUnlinkOpen(true)}>
                <Unlink size={13} /> Unlink
              </button>
            </div>
          </div>
        </div>
      )}

      {(!linked || form) && <LinkCard initialUrl={s.url ?? ""} way={form ?? "token"} replacing={linked} onWay={(w) => setForm(w)} onCancel={linked ? () => setForm(null) : undefined} onLinked={done} />}

      <UnlinkDialog open={unlinkOpen} onClose={() => setUnlinkOpen(false)} onDone={(d) => (done(d), setUnlinkOpen(false))} />
    </div>
  );
}

function LinkCard({ initialUrl, way, replacing, onWay, onCancel, onLinked }: { initialUrl: string; way: "token" | "trial"; replacing: boolean; onWay(w: "token" | "trial"): void; onCancel?: () => void; onLinked(s: Status): void }) {
  const [url, setUrl] = useState(initialUrl);
  const [token, setToken] = useState("");
  const [show, setShow] = useState(false);
  const [allowHttp, setAllowHttp] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const fail = (e: unknown) => setProblem(errMsg(e));
  const link = trpc.control.link.useMutation({ onSuccess: (d: any) => (toast.success("Linked to the control server"), onLinked(d)), onError: fail });
  const start = trpc.control.trialStart.useMutation({ onSuccess: (d: any) => (setSent(d.message), setProblem(null)), onError: fail });
  const verify = trpc.control.trialVerify.useMutation({ onSuccess: (d: any) => (toast.success("Free trial started; the server is linked"), onLinked(d)), onError: fail });
  const busy = link.isLoading || start.isLoading || verify.isLoading;
  const http = isHttp(url);
  const blockedByHttp = http && !allowHttp;

  return (
    <div className="card">
      <div className="card-head">
        <Link2 size={15} />
        <h3>{replacing ? "Replace the token" : "Link to a control server"}</h3>
      </div>
      <div className="card-body stack" style={{ gap: 14 }}>
        {!replacing && (
          <div className="seg" role="tablist" aria-label="How to link">
            <button type="button" role="tab" aria-selected={way === "token"} className={cx(way === "token" && "on")} onClick={() => (onWay("token"), setProblem(null))}>Paste a token</button>
            <button type="button" role="tab" aria-selected={way === "trial"} className={cx(way === "trial" && "on")} onClick={() => (onWay("trial"), setProblem(null))}>Start free trial</button>
          </div>
        )}
        <div>
          <label className="label" htmlFor="control-url">Control server address</label>
          <input id="control-url" className="input mono" placeholder="https://control.example.com" value={url} onChange={(e) => (setUrl(e.target.value), setProblem(null))} autoComplete="off" spellCheck={false} />
          {http && (
            <div className="stack" style={{ gap: 6, marginTop: 8 }}>
              <div className="hint warn-text">
                <AlertTriangle size={12} style={{ verticalAlign: -1 }} /> This address is http://, not https://. The server's token would cross the network in clear text, and anyone on the way could copy it.
              </div>
              <label className="check small">
                <input type="checkbox" checked={allowHttp} onChange={(e) => setAllowHttp(e.target.checked)} />
                <span>I understand, allow http (only for a test between servers I trust)</span>
              </label>
            </div>
          )}
        </div>

        {way === "token" || replacing ? (
          <form className="stack" style={{ gap: 14 }} onSubmit={(e) => (e.preventDefault(), setProblem(null), link.mutate({ url, token, allowInsecure: allowHttp }))}>
            <div>
              <label className="label" htmlFor="control-token">Access token</label>
              <div className="row" style={{ gap: 8 }}>
                <input id="control-token" className="input mono grow" type={show ? "text" : "password"} placeholder="dkc_…" value={token} onChange={(e) => (setToken(e.target.value), setProblem(null))} autoComplete="off" spellCheck={false} maxLength={300} />
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShow(!show)} aria-label={show ? "Hide the token" : "Show the token"}>
                  {show ? <EyeOff size={13} /> : <Eye size={13} />} {show ? "Hide" : "Show"}
                </button>
              </div>
              <div className="hint">Made in the admin portal: Users → the user → Access tokens. It starts with dkc_. It is tested before it is saved, and stored encrypted.</div>
            </div>
            {problem && <div className="hint bad-text" role="alert">{problem}</div>}
            <div className="row" style={{ gap: 8 }}>
              <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !url.trim() || !token.trim() || blockedByHttp}>
                {link.isLoading ? <Spinner size={13} /> : <Link2 size={13} />} {replacing ? "Save the new token" : "Link"}
              </button>
              {onCancel && <button type="button" className="btn btn-sm btn-ghost" onClick={onCancel}>Cancel</button>}
            </div>
          </form>
        ) : !sent ? (
          <form className="stack" style={{ gap: 14 }} onSubmit={(e) => (e.preventDefault(), setProblem(null), start.mutate({ url, email, allowInsecure: allowHttp }))}>
            <div>
              <label className="label" htmlFor="control-email">Your email</label>
              <input id="control-email" className="input" type="email" placeholder="you@example.com" value={email} onChange={(e) => (setEmail(e.target.value), setProblem(null))} autoComplete="email" />
              <div className="hint">The control server sends a 6-digit code. One free trial per email and per server.</div>
            </div>
            {problem && <div className="hint bad-text" role="alert">{problem}</div>}
            <div>
              <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !url.trim() || !email.trim() || blockedByHttp}>
                {start.isLoading ? <Spinner size={13} /> : <Mail size={13} />} Send me a code
              </button>
            </div>
          </form>
        ) : (
          <form className="stack" style={{ gap: 14 }} onSubmit={(e) => (e.preventDefault(), setProblem(null), verify.mutate({ url, email, code, allowInsecure: allowHttp }))}>
            <div className="muted small" role="status">{sent}</div>
            <div>
              <label className="label" htmlFor="control-code">The 6-digit code</label>
              <input id="control-code" className="input mono" inputMode="numeric" autoComplete="one-time-code" placeholder="123456" value={code} onChange={(e) => (setCode(e.target.value.replace(/[^\d\s-]/g, "").slice(0, 9)), setProblem(null))} style={{ maxWidth: 200, letterSpacing: "0.15em" }} />
            </div>
            {problem && <div className="hint bad-text" role="alert">{problem}</div>}
            <div className="row" style={{ gap: 8 }}>
              <button type="submit" className="btn btn-primary btn-sm" disabled={busy || code.replace(/\D/g, "").length !== 6}>
                {verify.isLoading ? <Spinner size={13} /> : <Link2 size={13} />} Start trial and link
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => (setSent(null), setCode(""))}>Use another email</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

function UnlinkDialog({ open, onClose, onDone }: { open: boolean; onClose(): void; onDone(s: Status): void }) {
  const [typed, setTyped] = useState("");
  const unlink = trpc.control.unlink.useMutation({ onSuccess: (d: any) => (toast.success("Unlinked from the control server"), setTyped(""), onDone(d)), onError: (e) => toast.error(errMsg(e)) });
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Unlink from the control server?"
      subtitle="Deploys and changes on this server then no longer ask the control server. Nothing stops them there any more: no plan limit, no pause, no block."
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-danger" disabled={typed.trim().toLowerCase() !== "unlink" || unlink.isLoading} onClick={() => unlink.mutate({ confirm: "unlink" })}>
            {unlink.isLoading ? <Spinner size={13} /> : <Unlink size={13} />} Unlink
          </button>
        </>
      }
    >
      <label className="label" htmlFor="unlink-confirm">Type unlink to confirm</label>
      <input id="unlink-confirm" className="input mono" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoFocus />
      <div className="hint">Running apps keep running. You can link again at any time.</div>
    </Dialog>
  );
}
