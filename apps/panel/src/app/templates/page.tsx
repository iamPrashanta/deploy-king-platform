"use client";

import { Fragment, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ExternalLink, HardDrive, Rocket, Search } from "lucide-react";
import { toast } from "sonner";
import { FitNotice, useFit } from "@/components/FitCheck";
import { trpc } from "@/utils/trpc";
import { useCrumbs } from "@/components/shell/Shell";
import { Dialog, PageHeader, Spinner, Tile, cx, errMsg } from "@/components/ui";
import { EnvEditor, generateSecret, type EnvRow } from "@/components/EnvEditor";
import { CATEGORIES, TEMPLATES, type Template } from "@/components/templates";
import { appUrl } from "@/components/apps";

export default function TemplatesPage() {
  useCrumbs([{ label: "Templates" }]);
  const router = useRouter();
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<string>("All");
  const [open, setOpen] = useState<Template | null>(null);
  const [name, setName] = useState("");
  const [env, setEnv] = useState<EnvRow[]>([]);
  const info = trpc.system.info.useQuery(undefined, { staleTime: 5 * 60_000 });
  const create = trpc.sites.create.useMutation();
  const makeDb = trpc.database.create.useMutation();
  const setVars = trpc.sites.envSetMany.useMutation();
  const redeploy = trpc.sites.redeploy.useMutation();
  // A template whose installer asks for the database: its details, shown once after the deploy.
  const [made, setMade] = useState<{ siteId: string; name: string; afterDeploy?: string; db?: Record<string, string> } | null>(null);
  const [busy, setBusy] = useState(false);
  // Will it fit? Asked for the open template, with the memory it needs.
  const fit = useFit(open?.memoryMb ?? 512, { enabled: !!open });
  const sites = trpc.sites.list.useQuery(undefined, { staleTime: 15_000 });

  const cats = ["All", ...CATEGORIES.filter((c) => TEMPLATES.some((t) => t.category === c))];
  const shown = useMemo(
    () =>
      TEMPLATES.filter((t) => (cat === "All" || t.category === cat) && (!q || `${t.name} ${t.description}`.toLowerCase().includes(q.toLowerCase()))).sort(
        (a, b) => CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category)
      ),
    [q, cat]
  );
  const baseDomain = info.data?.baseDomain ?? "localhost";
  const domain = `${name}.${baseDomain}`;
  const taken = (sites.data ?? []).some((s: any) => s.domain === domain);

  const pick = (t: Template) => {
    let n = t.id;
    let i = 2;
    const used = new Set((sites.data ?? []).map((s: any) => s.domain));
    while (used.has(`${n}.${baseDomain}`)) n = `${t.id}-${i++}`;
    setName(n);
    const url = appUrl(`${n}.${baseDomain}`, info.data);
    const vars = [...t.env, ...(info.data && !info.data.tls ? t.noTlsEnv ?? [] : [])];
    setEnv(
      vars.map((v) => ({
        key: v.key,
        value: v.secret ? (v.secretPrefix ?? "") + generateSecret("hex") : v.format ? v.format.replace("{url}", url) : v.appUrl ? url : v.appHost ? `${n}.${baseDomain}` : v.value ?? "",
        hint: v.label,
        generator: v.secret && !v.secretPrefix ? "hex" : undefined,
        ...(v.buildTime ? { buildTime: true } : {}),
        ...(v.required ? { required: true } : {}),
      }))
    );
    setOpen(t);
  };

  const deploy = async () => {
    if (!open) return;
    const t = open;
    const vars = env.filter((e) => e.key && e.value !== "");
    const input = (open.repo
        ? {
            // Framework starters go through the normal Git flow: the project check and the planner decide the build.
            domain,
            runtime: open.repo.buildAs ?? "auto",
            source: "git",
            repoUrl: open.repo.url,
            branch: open.repo.branch,
            rootDirectory: open.repo.rootDirectory,
            port: open.port,
            volumes: open.volumes,
            memoryLimit: open.memoryMb,
            autoDeploy: false,
            allowOverCapacity: fit.allowOverCapacity,
            env: vars.map((e) => ({ key: e.key, value: e.value, buildTime: !!e.buildTime })),
          }
        : {
            domain,
            runtime: "image",
            source: "image",
            image: open.image,
            port: open.port,
            volumes: open.volumes,
            memoryLimit: open.memoryMb,
            pidsLimit: open.pidsLimit,
            // With a database, the app waits until its database variables are set.
            deferDeploy: !!open.database,
            allowOverCapacity: fit.allowOverCapacity,
            env: vars.map((e) => ({ key: e.key, value: e.value })),
          }) as any;
    setBusy(true);
    let site: any = null;
    try {
      site = await create.mutateAsync(input);
      let db: Record<string, string> | undefined;
      if (t.database) {
        // The same path as Data, Databases: the database is listed there, linked to this app.
        const dbName = `${name.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "db_$1").slice(0, 24) || "app"}_${Math.random().toString(16).slice(2, 6)}`;
        const r: any = await makeDb.mutateAsync({ name: dbName, type: "pgsql", dbUser: dbName, siteId: site.id });
        const c = r.credentials;
        const part = { host: c.host, port: String(c.port), hostport: Number(c.port) === 5432 ? c.host : `${c.host}:${c.port}`, name: c.database, user: c.username, password: c.password, url: c.url } as Record<string, string>;
        await setVars.mutateAsync({ id: site.id, vars: Object.entries(t.database.env).map(([key, which]) => ({ key, value: part[which]! })) });
        await redeploy.mutateAsync({ id: site.id });
        if (t.database.showOnce) db = { Type: "PostgreSQL", Host: c.host, Port: String(c.port), Database: c.database, User: c.username, Password: c.password };
      }
      toast.success(`${t.name} is deploying`);
      if (db || t.afterDeploy) {
        setOpen(null);
        setMade({ siteId: site.id, name: t.name, ...(t.afterDeploy ? { afterDeploy: t.afterDeploy } : {}), ...(db ? { db } : {}) });
      } else router.push(`/apps/${site.id}`);
    } catch (e) {
      toast.error(site ? `${t.name} was created, but setting it up stopped: ${errMsg(e)}` : errMsg(e));
      if (site) router.push(`/apps/${site.id}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <PageHeader title="Templates" description="Ready-to-run apps. Pick one, check the settings, and it is live in about a minute with its data kept on a volume." />
      <div className="row wrap" style={{ marginBottom: 16 }}>
        <div className="input-group" style={{ maxWidth: 320, flex: 1 }}>
          <span className="addon"><Search size={14} /></span>
          <input className="input" placeholder="Search templates" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="seg" style={{ flexWrap: "wrap" }}>
          {cats.map((c) => <button key={c} className={cat === c ? "on" : ""} onClick={() => setCat(c)}>{c}</button>)}
        </div>
      </div>
      <div className="grid g3">
        {shown.map((t) => (
          <button key={t.id} className="card card-pad hoverable" style={{ textAlign: "left", display: "flex", flexDirection: "column", gap: 12 }} onClick={() => pick(t)}>
            <div className="row">
              <Tile name={t.name} color={t.color} size={38} />
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="strong">{t.name}</div>
                <div className="faint small">{t.category}</div>
              </div>
            </div>
            <div className="muted small" style={{ flex: 1 }}>{t.description}</div>
            <div className="row faint tiny" style={{ gap: 12 }}>
              <span className="mono ellipsis" style={{ maxWidth: 200 }}>{t.image ?? t.repo?.url.replace("https://github.com/", "")}</span>
              {t.volumes.length > 0 && <span className="row" style={{ gap: 4 }}><HardDrive size={11} /> keeps data</span>}
            </div>
          </button>
        ))}
      </div>

      <Dialog
        open={!!open}
        onClose={() => setOpen(null)}
        width={620}
        title={open ? <span className="row" style={{ gap: 10 }}><Tile name={open.name} color={open.color} size={28} /> Deploy {open.name}</span> : ""}
        subtitle={open?.description}
        footer={
          <>
            {open && <a className="btn btn-ghost" href={open.docs} target="_blank" rel="noreferrer"><ExternalLink size={14} /> Docs</a>}
            <span className="grow" />
            <button className="btn" onClick={() => setOpen(null)}>Cancel</button>
            <button className="btn btn-primary" disabled={!name || taken || busy || fit.blocked} onClick={deploy}>
              {busy ? <Spinner /> : <><Rocket size={14} /> Deploy</>}
            </button>
          </>
        }
      >
        {open && (
          <div className="stack" style={{ gap: 16 }}>
            <FitNotice state={fit} showFits={false} />
            {open.needs && <div className="notice warn small">{open.needs}</div>}
            {open.memoryMb && open.memoryMb >= 4096 && <div className="notice warn small">This app needs about {open.memoryMb / 1024} GB of memory for itself. Check that the server has it free.</div>}
            {open.repo && <div className="faint small">Deploys the public starter repository. To change the code, fork it and deploy your fork from New app.</div>}
            <div>
              <label className="label">Name</label>
              <div className="input-group">
                <input className="input" value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-"))} />
                <span className="addon mono" style={{ fontSize: 12.5 }}>.{baseDomain}</span>
              </div>
              {taken && <div className="hint bad-text">Another app already uses this address.</div>}
            </div>
            <dl className="kv">
              {open.repo ? (
                <><dt>Repository</dt><dd className="mono small">{open.repo.url.replace("https://github.com/", "")} @ {open.repo.branch}{open.repo.rootDirectory ? ` / ${open.repo.rootDirectory}` : ""}</dd></>
              ) : (
                <><dt>Image</dt><dd className="mono small">{open.image}</dd></>
              )}
              <dt>Port</dt><dd>{open.port ?? "Found by the project check"}</dd>
              <dt>Memory</dt><dd>{open.memoryMb ? `${open.memoryMb >= 1024 ? `${open.memoryMb / 1024} GB` : `${open.memoryMb} MB`}` : "512 MB"} <span className="faint small">· change later in the app's settings</span></dd>
              {open.database && <><dt>Database</dt><dd>PostgreSQL, made for this app. It shows on the Databases page.</dd></>}
              <dt>Volumes</dt>
              <dd>{open.volumes.length ? open.volumes.map((v) => <div key={v.name} className="mono small">{v.name} → {v.mountPath}</div>) : <span className="faint">None, nothing is stored</span>}</dd>
            </dl>
            <div>
              <div className="label">Environment variables</div>
              {env.length === 0 && <div className="faint small" style={{ marginBottom: 8 }}>This template needs none.</div>}
              <EnvEditor rows={env} onChange={setEnv} />
            </div>
          </div>
        )}
      </Dialog>
      <Dialog
        open={!!made}
        onClose={() => made && router.push(`/apps/${made.siteId}`)}
        width={560}
        title={made ? `${made.name} is deploying` : ""}
        footer={<button className="btn btn-primary" onClick={() => made && router.push(`/apps/${made.siteId}`)}>Open the app</button>}
      >
        {made && (
          <div className="stack" style={{ gap: 12 }}>
            {made.afterDeploy && <div>{made.afterDeploy}</div>}
            {made.db && (
              <>
                <div className="notice warn small">Copy these now: the password is not shown again.</div>
                <dl className="kv">{Object.entries(made.db).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd className="mono small">{v}</dd></Fragment>)}</dl>
              </>
            )}
          </div>
        )}
      </Dialog>
    </div>
  );
}
