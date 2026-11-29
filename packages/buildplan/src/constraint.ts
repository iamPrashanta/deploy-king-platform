/**
 * Version constraints as composer.json, package.json "engines" and pyproject "requires-python" write them,
 * reduced to the one question the planner asks: does language version X.Y (any patch) satisfy it?
 *
 * Understood: ^8.3, ~8.2, ~8.2.0, >=8.1, >8.0, <=8.4, <8.4, =8.2, ==3.12, !=8.0, ~=3.10, 8.2.*, 8.*, 8.2,
 * hyphen ranges (8.1 - 8.3), AND with spaces or commas, OR with | or ||. Anything else counts as "no limit".
 */

type V = [number, number, number];

const parse = (s: string): { v: V; parts: number } | null => {
  const m = s.trim().replace(/^v/i, "").match(/^(\d+)(?:\.(\d+|\*|x))?(?:\.(\d+|\*|x))?/i);
  if (!m) return null;
  const nums = [m[1], m[2], m[3]].filter((x) => x !== undefined && /^\d+$/.test(x)).map(Number);
  return { v: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0], parts: nums.length };
};

const cmp = (a: V, b: V) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** One comparator against a concrete version. */
function test(term: string, v: V): boolean {
  const t = term.trim();
  if (!t || t === "*" || /^x$/i.test(t)) return true;
  const m = t.match(/^(\^|~=|~|>=|<=|>|<|==|=|!=)?\s*(.+)$/);
  if (!m) return true;
  const op = m[1] ?? "";
  const p = parse(m[2] ?? "");
  if (!p) return true;
  const b = p.v;
  const wildcard = /[*x]/i.test(m[2] ?? "");
  switch (op) {
    case ">=":
      return cmp(v, b) >= 0;
    case ">":
      return cmp(v, b) > 0;
    case "<=":
      return cmp(v, b) <= 0;
    case "<":
      return cmp(v, b) < 0;
    case "!=":
      return p.parts >= 3 ? cmp(v, b) !== 0 : !(v[0] === b[0] && (p.parts < 2 || v[1] === b[1]));
    case "^":
      // ^8.3 → >=8.3 <9; ^0.4 → >=0.4 <0.5
      if (cmp(v, b) < 0) return false;
      return b[0] > 0 ? v[0] === b[0] : v[0] === 0 && v[1] === b[1];
    case "~":
      // ~8.2 → >=8.2 <9 (composer); ~8.2.0 → >=8.2.0 <8.3
      if (cmp(v, b) < 0) return false;
      return p.parts >= 3 ? v[0] === b[0] && v[1] === b[1] : v[0] === b[0];
    case "~=":
      // ~=3.10 → >=3.10 <4; ~=3.10.2 → >=3.10.2 <3.11
      if (cmp(v, b) < 0) return false;
      return p.parts >= 3 ? v[0] === b[0] && v[1] === b[1] : v[0] === b[0];
    default: {
      // "8.2", "=8.2", "==3.12", "8.2.*", "8.*": everything that starts with the given parts
      if (p.parts >= 3 && !wildcard) return cmp(v, b) === 0;
      if (p.parts >= 2) return v[0] === b[0] && v[1] === b[1];
      return v[0] === b[0];
    }
  }
}

/** True when `version` ("8.3" or "8.3.4") satisfies `constraint`. An X.Y version stands for its newest patch. */
export function satisfies(version: string, constraint: string | null | undefined): boolean {
  if (!constraint || !constraint.trim()) return true;
  const p = parse(version);
  if (!p) return false;
  const v: V = [p.v[0], p.v[1], p.parts >= 3 ? p.v[2] : 999];
  return constraint
    .split(/\s*\|\|?\s*/)
    .some((alt) => {
      const a = alt.trim();
      const hyphen = a.match(/^(\S+)\s+-\s+(\S+)$/);
      if (hyphen) {
        // "8.1 - 8.3" includes every 8.3.x
        const upper = parse(hyphen[2] ?? "");
        const top = upper ? [...upper.v.slice(0, upper.parts), 999, 999].slice(0, 3).join(".") : "";
        return test(`>=${hyphen[1]}`, v) && (!top || test(`<=${top}`, v));
      }
      // AND: commas, or spaces between comparators (">=8.1 <8.4"), but not "> = 8"
      const terms = a.replace(/(\^|~=|~|>=|<=|>|<|==|=|!=)\s+/g, "$1").split(/[\s,]+/).filter(Boolean);
      return terms.every((t) => test(t, v));
    });
}

/**
 * The version to build with: the first of `preferred` (lowest supported first) that satisfies every
 * constraint, else the first of `fallback` (older, unsupported versions). Null when none does.
 */
export function pickVersion(constraints: Array<string | null | undefined>, preferred: string[], fallback: string[] = []): string | null {
  const ok = (v: string) => constraints.every((c) => satisfies(v, c));
  return preferred.find(ok) ?? fallback.find(ok) ?? null;
}
