import type { CSSProperties, ReactNode } from "react";

/**
 * Terminal colours in build and app logs (Composer, npm, Docker, Laravel's artisan…), shown as colours
 * instead of codes like "[90m". Only the SGR codes for colour and weight are understood; every other
 * escape sequence is dropped. Colours map to the panel's own palette, so they read in Night and Day.
 */

const ESC = /\x1b\[([0-9;]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>]/g;

const BASIC: Record<number, string> = {
  0: "var(--muted-2)", // black: on a dark log it would vanish; dim instead
  1: "var(--red)",
  2: "var(--green)",
  3: "var(--amber)",
  4: "var(--blue)",
  5: "var(--violet, var(--blue))",
  6: "var(--cyan, var(--blue))",
  7: "var(--text)",
};

type Style = { color?: string; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean };

function apply(params: number[], s: Style): Style {
  const next = { ...s };
  if (params.length === 0) return {};
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p === 0) Object.keys(next).forEach((k) => delete (next as any)[k]);
    else if (p === 1) next.bold = true;
    else if (p === 2) next.dim = true;
    else if (p === 3) next.italic = true;
    else if (p === 4) next.underline = true;
    else if (p === 22) (next.bold = false), (next.dim = false);
    else if (p === 23) next.italic = false;
    else if (p === 24) next.underline = false;
    else if (p >= 30 && p <= 37) next.color = BASIC[p - 30];
    else if (p >= 90 && p <= 97) next.color = p === 90 ? "var(--muted-2)" : BASIC[p - 90];
    else if (p === 39) delete next.color;
    else if (p === 38 || p === 48) {
      // 256 colours (38;5;n) or true colour (38;2;r;g;b): the foreground only, kept close to the palette.
      const mode = params[i + 1];
      if (mode === 5) {
        const n = params[i + 2];
        if (p === 38 && n !== undefined) next.color = n < 8 ? BASIC[n] : n < 16 ? BASIC[n - 8] : n >= 232 && n < 244 ? "var(--muted-2)" : undefined;
        i += 2;
      } else if (mode === 2) {
        const [r, g, b] = [params[i + 2], params[i + 3], params[i + 4]];
        if (p === 38 && [r, g, b].every((v) => typeof v === "number")) next.color = `rgb(${r} ${g} ${b})`;
        i += 4;
      }
    }
    // background colours (40–47, 100–107, 49) are ignored on purpose: the log keeps its own background.
  }
  return next;
}

function css(s: Style): CSSProperties | undefined {
  const out: CSSProperties = {};
  if (s.color) out.color = s.color;
  if (s.bold) out.fontWeight = 600;
  if (s.dim) out.opacity = 0.7;
  if (s.italic) out.fontStyle = "italic";
  if (s.underline) out.textDecoration = "underline";
  return Object.keys(out).length ? out : undefined;
}

/** A progress line rewritten with \r shows only its last state; a trailing \r is ignored. */
function lastState(line: string): string {
  const parts = line.replace(/\r+$/, "").split("\r");
  return parts[parts.length - 1];
}

/** The text without any escape codes (for searching and for deciding a line's colour). */
export function stripAnsi(text: string): string {
  return lastState(text).replace(ESC, "");
}

/** One log line, with its colours. Lines without escape codes come back as plain text. */
export function AnsiText({ text }: { text: string }): ReactNode {
  const line = lastState(text);
  if (!line.includes("\x1b")) return line;
  const out: ReactNode[] = [];
  let style: Style = {};
  let last = 0;
  let key = 0;
  const push = (chunk: string) => {
    if (!chunk) return;
    const st = css(style);
    out.push(st ? <span key={key++} style={st}>{chunk}</span> : chunk);
  };
  ESC.lastIndex = 0;
  for (let m = ESC.exec(line); m; m = ESC.exec(line)) {
    push(line.slice(last, m.index));
    last = ESC.lastIndex;
    if (m[2] === "m") style = apply(m[1] === "" ? [] : m[1].split(";").map((n) => Number(n) || 0), style);
  }
  push(line.slice(last));
  return out;
}
