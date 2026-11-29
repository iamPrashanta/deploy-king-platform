"use client";

import { Eye, EyeOff, Plus, Trash2, Wand2 } from "lucide-react";
import { useState } from "react";

export type EnvRow = { key: string; value: string; hint?: string; generator?: "hex" | "laravel"; required?: boolean; buildTime?: boolean };

/** Frameworks bake these into the bundle while building, so they must be there at build time. */
export const isBuildTimeKey = (key: string) => /^(NEXT_PUBLIC_|VITE_|REACT_APP_|NUXT_PUBLIC_|GATSBY_|EXPO_PUBLIC_|PUBLIC_|VUE_APP_)/.test(key);
/** A row's build switch: what the user chose, otherwise guessed from the name. */
export const rowBuildTime = (r: EnvRow) => r.buildTime ?? isBuildTimeKey(r.key);

export function generateSecret(kind: "hex" | "laravel" = "hex") {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  if (kind === "laravel") return "base64:" + btoa(String.fromCharCode(...bytes));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Parses pasted .env text into rows (KEY=value, comments ignored). */
export function parseDotenv(text: string): EnvRow[] {
  const rows: EnvRow[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    const q = v.match(/^(['"])(.*)\1$/);
    v = q ? q[2] : v;
    rows.push({ key: m[1], value: v });
  }
  return rows;
}

export function EnvEditor({ rows, onChange, build = false }: { rows: EnvRow[]; onChange: (rows: EnvRow[]) => void; build?: boolean }) {
  const [show, setShow] = useState(false);
  const [paste, setPaste] = useState(false);
  const [pasted, setPasted] = useState("");
  const set = (i: number, patch: Partial<EnvRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div>
      {rows.length > 0 && (
        <div className={build ? "env-rows has-build" : "env-rows"}>
          {/* Column names once, instead of a label on every row. */}
          <div className="env-head" aria-hidden>
            <span>Name</span>
            <span>Value</span>
            {build && <span className="env-build-head" title="Also give the variable to the build. Needed for NEXT_PUBLIC_, VITE_ and similar, which are read while building.">Build</span>}
            <span />
          </div>
          {rows.map((r, i) => (
            <div key={i} className="env-row">
              <input
                className="input mono"
                placeholder="KEY"
                aria-label="Name"
                value={r.key}
                onChange={(e) => set(i, { key: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_") })}
              />
              <div className="input-group" style={{ minWidth: 0 }}>
                <input
                  className="input mono"
                  type={show ? "text" : "password"}
                  placeholder={r.hint || (r.required ? "Required" : "value")}
                  aria-label={r.key ? `Value of ${r.key}` : "Value"}
                  aria-invalid={r.required && !r.value ? true : undefined}
                  value={r.value}
                  onChange={(e) => set(i, { value: e.target.value })}
                  style={r.required && !r.value ? { borderColor: "color-mix(in srgb, var(--amber) 55%, var(--border))" } : undefined}
                />
                {r.generator && (
                  <button type="button" className="addon" title="Generate a random secret" onClick={() => set(i, { value: generateSecret(r.generator) })}>
                    <Wand2 size={13} /> Generate
                  </button>
                )}
              </div>
              {build && (
                <label className="env-build" title="Also give this variable to the build. Needed for NEXT_PUBLIC_, VITE_ and similar, which are read while building.">
                  <input type="checkbox" checked={rowBuildTime(r)} onChange={(e) => set(i, { buildTime: e.target.checked })} />
                  <span className="sr-only">Build</span>
                </label>
              )}
              <button type="button" className="icon-btn" aria-label={r.key ? `Remove ${r.key}` : "Remove"} onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                <Trash2 size={15} />
              </button>
            </div>
          ))}
          {build && <div className="hint env-build-hint">Ticked: the build gets the variable too. Names like NEXT_PUBLIC_ and VITE_ are ticked for you.</div>}
        </div>
      )}
      {paste && (
        <div style={{ marginTop: 10 }}>
          <textarea className="textarea mono" placeholder={"DATABASE_URL=postgres://...\nAPI_KEY=..."} value={pasted} onChange={(e) => setPasted(e.target.value)} />
          <div className="row" style={{ marginTop: 8 }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => {
                const add = parseDotenv(pasted);
                const keys = new Set(add.map((a) => a.key));
                onChange([...rows.filter((r) => !keys.has(r.key)), ...add]);
                setPasted("");
                setPaste(false);
              }}
            >
              Add {parseDotenv(pasted).length || ""} variables
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setPaste(false)}>Cancel</button>
          </div>
        </div>
      )}
      <div className="row" style={{ marginTop: 10 }}>
        <button type="button" className="btn btn-sm" onClick={() => onChange([...rows, { key: "", value: "" }])}>
          <Plus size={13} /> Add variable
        </button>
        {!paste && (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setPaste(true)}>Paste .env</button>
        )}
        {rows.length > 0 && (
          <button type="button" className="btn btn-sm btn-ghost right" onClick={() => setShow((s) => !s)}>
            {show ? <EyeOff size={13} /> : <Eye size={13} />} {show ? "Hide values" : "Show values"}
          </button>
        )}
      </div>
    </div>
  );
}
