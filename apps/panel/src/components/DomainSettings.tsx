"use client";

import { useState } from "react";
import { CheckCircle2, Cloud, ExternalLink, KeyRound, Server, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/utils/trpc";
import { Dialog, Skeleton, Spinner, errMsg, timeAgo } from "@/components/ui";

/**
 * Settings › Domains (admins): connect Cloudflare so the DNS records of app domains are made for you,
 * and the address domains must point to.
 */

function CloudflareCard({ s, onChange }: { s: any; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState("");
  const [confirm, setConfirm] = useState(false);
  const connect = trpc.domains.cloudflareConnect.useMutation({
    onSuccess: (r: any) => {
      toast.success(r.zones.length ? `Connected. The token can see ${r.zones.length} zone${r.zones.length === 1 ? "" : "s"}.` : "Connected, but the token cannot see any zone yet.");
      setOpen(false);
      setToken("");
      onChange();
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  const disconnect = trpc.domains.cloudflareDisconnect.useMutation({
    onSuccess: () => { toast.success("Cloudflare disconnected"); setConfirm(false); onChange(); },
    onError: (e) => toast.error(errMsg(e)),
  });
  const cf = s.cloudflare;
  return (
    <div className="card">
      <div className="card-head">
        <Cloud size={15} />
        <h3>Cloudflare</h3>
        <span className="right row" style={{ gap: 6 }}>
          {cf.source === "panel" && <button className="btn btn-sm btn-danger" onClick={() => setConfirm(true)}><Trash2 size={13} /> Disconnect</button>}
          <button className="btn btn-sm" onClick={() => setOpen(true)}><KeyRound size={13} /> {cf.source === "panel" ? "Use another token" : "Connect"}</button>
        </span>
      </div>
      <div className="card-body stack" style={{ gap: 12 }}>
        {cf.source === "panel" ? (
          <>
            <div className="row small" style={{ gap: 6 }}><CheckCircle2 size={15} className="ok-text" /> Connected with the token ending in <span className="mono">{cf.hint}</span>, checked {timeAgo(cf.verifiedAt)}.</div>
            <div className="small muted">When a domain you add to an app is in one of these zones, its DNS records are made there for you. Records that were there before are never changed without asking.</div>
            <div className="row wrap" style={{ gap: 6 }}>
              {cf.zones.length ? cf.zones.map((z: any) => <span key={z.name} className="badge mono">{z.name}{z.status !== "active" ? ` (${z.status})` : ""}</span>) : <span className="small warn-text">The token cannot see any zone. Give it access to your zones on Cloudflare, then connect again.</span>}
            </div>
          </>
        ) : cf.source === "env" ? (
          <div className="small muted">A token is set on the server (CLOUDFLARE_API_TOKEN), and it is used until you connect one here. A token connected here is stored encrypted and is easier to change.</div>
        ) : (
          <div className="small muted">Not connected. Domains still work: you create the DNS records yourself and the app's Domains tab shows exactly which. Connect Cloudflare to have them made for you.</div>
        )}
      </div>

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        width={600}
        title="Connect Cloudflare"
        subtitle="Deploy King uses the token only to read your zones and to edit DNS records of the domains you add."
        footer={<><button className="btn" onClick={() => setOpen(false)}>Cancel</button><button className="btn btn-primary" disabled={token.trim().length < 20 || connect.isLoading} onClick={() => connect.mutate({ token: token.trim() })}>{connect.isLoading ? <Spinner /> : "Verify and connect"}</button></>}
      >
        <ol className="stack" style={{ gap: 14, listStyle: "none" }}>
          <li className="row top">
            <span className="step-num">1</span>
            <div className="grow">
              <div className="strong">Create an API token on Cloudflare</div>
              <div className="muted small">Use the template <b>Edit zone DNS</b>, or give it the permissions <b>Zone › Zone › Read</b> and <b>Zone › DNS › Edit</b>. Under Zone Resources, pick all zones or only the ones you use here.</div>
              <a className="btn btn-sm" style={{ marginTop: 8 }} href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer"><ExternalLink size={13} /> Open Cloudflare API tokens</a>
            </div>
          </li>
          <li className="row top">
            <span className="step-num">2</span>
            <div className="grow">
              <div className="strong">Paste it here</div>
              <input className="input mono" style={{ marginTop: 6 }} type="password" autoComplete="off" placeholder="Cloudflare API token" value={token} onChange={(e) => setToken(e.target.value)} autoFocus />
              <div className="hint"><KeyRound size={11} style={{ verticalAlign: -1 }} /> The token is checked with Cloudflare, then stored encrypted on this server. It is never shown again and never written into logs.</div>
            </div>
          </li>
        </ol>
      </Dialog>
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Disconnect Cloudflare?"
        subtitle="The token is deleted from this server. DNS records already made stay in Cloudflare, and the domains keep working."
        footer={<><button className="btn" onClick={() => setConfirm(false)}>Cancel</button><button className="btn btn-danger" disabled={disconnect.isLoading} onClick={() => disconnect.mutate()}>{disconnect.isLoading ? <Spinner /> : "Disconnect"}</button></>}
      >
        <div className="small muted">Removing a domain later then leaves its record in Cloudflare; remove it there yourself.</div>
      </Dialog>
    </div>
  );
}

function AddressCard({ s, onChange }: { s: any; onChange: () => void }) {
  const [v4, setV4] = useState<string>((s.server.source === "settings" ? s.server.ipv4 : []).join(", "));
  const [v6, setV6] = useState<string>((s.server.source === "settings" ? s.server.ipv6 : []).join(", "));
  const save = trpc.domains.setServerAddress.useMutation({ onSuccess: () => { toast.success("Saved. Domains that are not right yet are checked again."); onChange(); }, onError: (e) => toast.error(errMsg(e)) });
  const split = (x: string) => x.split(/[\s,]+/).map((y) => y.trim()).filter(Boolean);
  const from: Record<string, string> = { settings: "set here", environment: "from the server's settings (DBBKP_PUBLIC_IP)", detected: "found by asking from outside", unknown: "not known" };
  return (
    <div className="card">
      <div className="card-head"><Server size={15} /><h3>This server's address</h3></div>
      <div className="card-body stack" style={{ gap: 12 }}>
        <div className="small muted">Domains must point here. Now: <span className="mono">{[...s.server.ipv4, ...s.server.ipv6].join(", ") || "none"}</span> ({from[s.server.source]}). Change it only when the server is behind a load balancer or another address.</div>
        <div className="row wrap" style={{ gap: 10 }}>
          <div className="grow" style={{ minWidth: 200 }}><label className="label">IPv4</label><input className="input mono" placeholder="203.0.113.10" value={v4} onChange={(e) => setV4(e.target.value)} /></div>
          <div className="grow" style={{ minWidth: 200 }}><label className="label">IPv6 (optional)</label><input className="input mono" placeholder="2001:db8::10" value={v6} onChange={(e) => setV6(e.target.value)} /></div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn btn-primary btn-sm" disabled={save.isLoading} onClick={() => save.mutate({ ipv4: split(v4), ipv6: split(v6) })}>{save.isLoading ? <Spinner /> : "Save"}</button>
          <span className="hint">Leave both empty to find it by itself.</span>
        </div>
        {!s.routing && <div className="notice warn small">The proxy is not set up to read custom domains (DK_TRAEFIK_DYNAMIC_DIR is not set). Run the installer again to update the server.</div>}
      </div>
    </div>
  );
}

export function DomainSettings() {
  const q = trpc.domains.settings.useQuery();
  const utils = trpc.useContext();
  if (q.error) return <div className="notice bad">{q.error.message}</div>;
  if (!q.data) return <div className="stack"><Skeleton h={120} /><Skeleton h={160} /></div>;
  const onChange = () => utils.domains.settings.invalidate();
  return (
    <div className="stack" style={{ gap: 14 }}>
      <CloudflareCard s={q.data} onChange={onChange} />
      <AddressCard key={JSON.stringify(q.data.server)} s={q.data} onChange={onChange} />
    </div>
  );
}
