"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRight, CheckCircle2, Cloud, ExternalLink, Globe, Info, RefreshCw, Star, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/utils/trpc";
import { Badge, CopyButton, Dialog, Empty, Skeleton, Spinner, errMsg, timeAgo } from "@/components/ui";
import { useCan } from "@/components/useCan";

/**
 * The "Domains" tab of an app: its own domains next to its built-in address. Add a name, see which DNS
 * records to set and whether they are right yet; HTTPS follows by itself.
 */

const TONE: Record<string, "ok" | "bad" | "warn" | "info"> = { active: "ok", issuing: "info", waiting: "warn", problem: "bad" };
const ROLE: Record<string, string> = { primary: "Primary", alias: "Also serves the app", redirect: "Redirects" };

function useDebounced<T>(value: T, ms = 350) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function AddDomain({ site, cloudflare, onDone }: { site: any; cloudflare: boolean; onDone: (r: any) => void }) {
  const [value, setValue] = useState("");
  const [www, setWww] = useState(true);
  const [proxied, setProxied] = useState(false);
  const typed = useDebounced(value.trim());
  const preview = trpc.domains.preview.useQuery({ siteId: site.id, hostname: typed }, { enabled: typed.length > 3, keepPreviousData: true, refetchOnWindowFocus: false });
  const p: any = typed.length > 3 ? preview.data : null;
  const add = trpc.domains.add.useMutation({
    onSuccess: (r: any) => {
      setValue("");
      onDone({ ...r, proxied });
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  const submit = () => value.trim() && add.mutate({ siteId: site.id, hostname: value.trim(), www: !!(www && p?.ok && p.partner), proxied });
  return (
    <div className="card">
      <div className="card-head"><Globe size={15} /><h3>Add a domain</h3></div>
      <div className="card-body stack" style={{ gap: 10 }}>
        <form className="row" style={{ gap: 8 }} onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <input className="input mono grow" placeholder="example.com" value={value} onChange={(e) => setValue(e.target.value)} aria-label="Domain" aria-invalid={!!(p && !p.ok)} />
          <button className="btn btn-primary" type="submit" disabled={!value.trim() || add.isLoading || (p && !p.ok)}>{add.isLoading ? <Spinner /> : "Add"}</button>
        </form>
        {p && !p.ok && <div className="small bad-text">{p.problem}</div>}
        {p?.ok && p.partner && (
          <label className="check small">
            <input type="checkbox" checked={www} onChange={(e) => setWww(e.target.checked)} />
            <span>Also add <span className="mono">{p.partnerDisplay}</span> and redirect it to <span className="mono">{p.display}</span></span>
          </label>
        )}
        {p?.ok && p.partnerProblem && <div className="small muted">{p.partnerProblem}</div>}
        {p?.ok && p.cloudflareZone && (
          <>
            <div className="small muted row" style={{ gap: 6 }}><Cloud size={13} /> {p.display} is in your Cloudflare zone {p.cloudflareZone}. The DNS records are made there for you.</div>
            <label className="check small">
              <input type="checkbox" checked={proxied} onChange={(e) => setProxied(e.target.checked)} />
              <span>Send visitors through Cloudflare (proxied). Then set Cloudflare's SSL/TLS mode to Full.</span>
            </label>
          </>
        )}
        {!p && <div className="hint">{cloudflare ? "One name at a time. No wildcards (*.example.com) yet." : "One name at a time. No wildcards (*.example.com) yet. Connect Cloudflare in Settings › Domains to have the records made for you."}</div>}
      </div>
    </div>
  );
}

function Records({ d }: { d: any }) {
  if (!d.records.length) return <div className="small muted">This server's public address is not known yet. An admin can set it in Settings › Domains.</div>;
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="small muted">{d.cloudflare ? "Cloudflare has this record:" : "Create this record where you manage DNS for the domain:"}</div>
      <table className="table small">
        <thead><tr><th>Type</th><th>Name</th><th>Value</th><th /></tr></thead>
        <tbody>
          {d.records.map((r: any) => (
            <tr key={r.type + r.value}>
              <td className="mono">{r.type}</td>
              <td className="mono">{r.name}</td>
              <td className="mono">{r.value}{r.optional ? <span className="faint"> (optional, IPv6)</span> : null}</td>
              <td style={{ textAlign: "right" }}><CopyButton text={r.value} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DomainRow({ d, site, canEdit, onChange }: { d: any; site: any; canEdit: boolean; onChange: (r: any) => void }) {
  const [confirm, setConfirm] = useState(false);
  const onError = (e: unknown) => toast.error(errMsg(e));
  const check = trpc.domains.check.useMutation({ onSuccess: (r: any) => { onChange(r); toast(r.domain.statusText + (r.domain.message ? `: ${r.domain.message}` : "")); }, onError });
  const primary = trpc.domains.makePrimary.useMutation({ onSuccess: onChange, onError });
  const role = trpc.domains.setRole.useMutation({ onSuccess: onChange, onError });
  const remove = trpc.domains.remove.useMutation({
    onSuccess: (r: any) => {
      setConfirm(false);
      onChange(r);
      if (r.warning) toast.warning(r.warning);
      else toast.success(r.cloudflareRecordDeleted ? `${d.display} removed, and its DNS record in Cloudflare` : `${d.display} removed`);
    },
    onError,
  });
  const busy = check.isLoading || primary.isLoading || role.isLoading || remove.isLoading;
  const showRecords = d.status !== "active";
  return (
    <div className="stack" style={{ padding: "14px 18px", gap: 10 }}>
      <div className="row wrap" style={{ gap: 10 }}>
        <a className="link strong mono row" style={{ gap: 5 }} href={d.url} target="_blank" rel="noreferrer">{d.display}<ExternalLink size={12} /></a>
        <Badge tone={TONE[d.status]}>{d.statusText}</Badge>
        <span className="small muted row" style={{ gap: 4 }}>
          {d.role === "primary" && <Star size={12} />}
          {d.role === "redirect" && d.redirectsTo ? <>Redirects <ArrowRight size={12} /> <span className="mono">{d.redirectsTo}</span></> : ROLE[d.role]}
        </span>
        {d.cloudflare && <span className="small faint row" style={{ gap: 4 }}><Cloud size={12} /> {d.cloudflare.proxied ? "Proxied by Cloudflare" : "DNS in Cloudflare"}</span>}
        {canEdit && (
          <span className="right row" style={{ gap: 6 }}>
            <button className="btn btn-sm" disabled={busy} onClick={() => check.mutate({ id: d.id })}>{check.isLoading ? <Spinner size={13} /> : <RefreshCw size={13} />} Check again</button>
            {d.role !== "primary" && <button className="btn btn-sm" disabled={busy} onClick={() => primary.mutate({ id: d.id })}><Star size={13} /> Make primary</button>}
            {d.role === "alias" && <button className="btn btn-sm" disabled={busy} onClick={() => role.mutate({ id: d.id, role: "redirect" })}>Redirect to primary</button>}
            {d.role === "redirect" && <button className="btn btn-sm" disabled={busy} onClick={() => role.mutate({ id: d.id, role: "alias" })}>Serve the app here</button>}
            <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => setConfirm(true)}><Trash2 size={13} /> Remove</button>
          </span>
        )}
      </div>
      {d.message && d.status !== "active" && (
        <div className="small row top" style={{ gap: 6 }}>
          {d.status === "problem" ? <AlertTriangle size={14} className="bad-text" /> : <Info size={14} className="muted" />}
          <span>{d.message}</span>
        </div>
      )}
      {d.status === "active" && (
        <div className="small muted row" style={{ gap: 6 }}>
          <CheckCircle2 size={14} className="ok-text" />
          {d.certState === "issued" ? `HTTPS works${d.certExpiresAt ? `. The certificate renews by itself (now valid until ${new Date(d.certExpiresAt).toLocaleDateString()})` : ""}.` : d.certState === "cloudflare" ? "Cloudflare serves HTTPS to visitors. Its SSL/TLS mode should be Full." : "Live over HTTP. HTTPS is switched off on this server."}
        </div>
      )}
      {d.status === "issuing" && <div className="small muted">DNS is right. Let's Encrypt usually issues the certificate within a few minutes.</div>}
      {showRecords && <Records d={d} />}
      <div className="small faint">{d.lastCheckedAt ? `Checked ${timeAgo(d.lastCheckedAt)}` : "Not checked yet"}{showRecords && d.nextCheckAt ? ` · next check ${new Date(d.nextCheckAt) > new Date() ? `in ${Math.max(1, Math.round((new Date(d.nextCheckAt).getTime() - Date.now()) / 60_000))} min` : "soon"}` : ""}</div>
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Remove ${d.display}?`}
        subtitle={`${site.domain} stops answering on this name. The app itself keeps running.`}
        footer={<><button className="btn" onClick={() => setConfirm(false)}>Cancel</button><button className="btn btn-danger" disabled={remove.isLoading} onClick={() => remove.mutate({ id: d.id })}>{remove.isLoading ? <Spinner /> : "Remove"}</button></>}
      >
        <div className="small">
          {d.cloudflare?.created ? "Deploy King made its DNS record in Cloudflare, so that record is deleted too." : d.cloudflare ? "Its DNS record in Cloudflare was there before, so it is left as it is." : "Remove its DNS record where you manage DNS, if you do not need it."}
        </div>
      </Dialog>
    </div>
  );
}

/** Cloudflare already had records for a name: show them and ask before replacing. */
function ConflictDialog({ items, onClose, onDone }: { items: any[]; onClose: () => void; onDone: (r: any) => void }) {
  const first = items[0];
  const setDns = trpc.domains.setDns.useMutation({
    onSuccess: (r: any) => { toast.success("Record replaced in Cloudflare"); onDone(r); },
    onError: (e) => toast.error(errMsg(e)),
  });
  if (!first) return null;
  return (
    <Dialog
      open
      onClose={onClose}
      title="This name already has DNS records in Cloudflare"
      subtitle={first.message}
      footer={<><button className="btn" onClick={onClose}>Keep them</button><button className="btn btn-primary" disabled={setDns.isLoading} onClick={() => setDns.mutate({ id: first.id, replace: true, proxied: !!first.proxied })}>{setDns.isLoading ? <Spinner /> : "Replace them"}</button></>}
    >
      <table className="table small">
        <thead><tr><th>Type</th><th>Name</th><th>Value</th></tr></thead>
        <tbody>{first.existing.map((r: any) => <tr key={r.id}><td className="mono">{r.type}</td><td className="mono">{r.name}</td><td className="mono">{r.content}{r.proxied ? " (proxied)" : ""}</td></tr>)}</tbody>
      </table>
      <div className="small muted" style={{ marginTop: 10 }}>If you keep them, the name keeps pointing where it does now and waits for DNS here.</div>
    </Dialog>
  );
}

export function DomainsTab({ site }: { site: any }) {
  const utils = trpc.useContext();
  const can = useCan();
  const canEdit = can("site.deploy");
  const q = trpc.domains.list.useQuery({ siteId: site.id }, { refetchInterval: (d: any) => (d?.domains?.some((x: any) => x.status !== "active") ? 15_000 : 60_000) });
  const [conflicts, setConflicts] = useState<any[]>([]);
  const refresh = (r?: any) => {
    if (r?.domains) utils.domains.list.setData({ siteId: site.id }, (old: any) => (old ? { ...old, domains: r.domains } : old));
    utils.domains.list.invalidate({ siteId: site.id });
  };
  const data: any = q.data;
  if (q.error) return <div className="notice bad">{q.error.message}</div>;
  if (!data) return <div className="stack"><Skeleton h={90} /><Skeleton h={160} /></div>;
  return (
    <div className="stack" style={{ gap: 14 }}>
      {canEdit && (
        <AddDomain
          site={site}
          cloudflare={data.cloudflare.connected}
          onDone={(r) => {
            refresh(r);
            const names = r.added.map((d: any) => d.display).join(" and ");
            toast.success(r.added.every((d: any) => d.status === "active") ? `${names} is live` : `${names} added`);
            for (const s of r.skipped) toast(s.reason);
            for (const c of r.cloudflare.filter((c: any) => c.status === "error")) toast.error(c.message);
            setConflicts(r.cloudflare.filter((c: any) => c.status === "conflict").map((c: any) => ({ ...c, proxied: r.proxied, id: r.domains.find((d: any) => d.hostname === c.hostname)?.id })));
          }}
        />
      )}
      <div className="card">
        <div className="card-head"><h3>Domains</h3></div>
        <div className="list">
          <div className="row wrap" style={{ padding: "14px 18px", gap: 10 }}>
            <a className="link mono row" style={{ gap: 5 }} href={data.builtIn.url} target="_blank" rel="noreferrer">{data.builtIn.hostname}<ExternalLink size={12} /></a>
            <Badge>Built-in address</Badge>
            <span className="small muted">Always works, whatever you add here.</span>
          </div>
          {data.domains.map((d: any) => <DomainRow key={d.id} d={d} site={site} canEdit={canEdit} onChange={refresh} />)}
        </div>
        {!data.domains.length && (
          <Empty icon={<Globe size={18} />} title="No domains of your own yet">
            Add example.com and the www name comes with it. You see which DNS records to create, and HTTPS is set up by itself once they point here.
          </Empty>
        )}
      </div>
      {!data.server.known && <div className="notice warn small"><AlertTriangle size={15} className="warn-text" /><span>This server's public address is not known, so DNS cannot be checked. An admin can set it in Settings › Domains.</span></div>}
      {!data.tls && <div className="small faint row" style={{ gap: 6 }}><Info size={13} /> HTTPS is switched off on this server, so domains are served over plain HTTP.</div>}
      {conflicts.length > 0 && <ConflictDialog items={conflicts} onClose={() => setConflicts(conflicts.slice(1))} onDone={(r) => { refresh(r); setConflicts(conflicts.slice(1)); }} />}
    </div>
  );
}
