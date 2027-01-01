// Corrections that testers choose to send from the page. Text only: no audio, no IP address, no cookies.
//   POST /api/feedback          save one correction (same-site requests only)
//   GET  /api/feedback?key=...  read them all, newest first (HTML table; add &format=csv for a spreadsheet)

const LIMITS = { heard: 300, correct: 300, note: 1000, context: 600, dialect: 20, source: 10, tester: 60, version: 20, engine: 40 };
const SITES = [/^https:\/\/([a-z0-9-]+\.)?pandan-hams\.pages\.dev$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

// clean keeps the known fields as trimmed, length-capped strings; null when there is nothing to act on
export function clean(body) {
  if (!body || typeof body !== "object") return null;
  const f = {};
  for (const [k, max] of Object.entries(LIMITS)) f[k] = String(body[k] ?? "").trim().slice(0, max);
  return f.correct || f.note ? f : null;
}

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

export async function onRequestPost({ request, env }) {
  const origin = request.headers.get("origin") || "";
  if (!SITES.some(re => re.test(origin))) return json(403, { error: "origin" });
  if (Number(request.headers.get("content-length") || 0) > 8192) return json(413, { error: "too large" });
  let body;
  try { body = await request.json(); } catch { return json(400, { error: "json" }); }
  const f = clean(body);
  if (!f) return json(400, { error: "empty" });
  await env.DB.prepare(
    "INSERT INTO feedback (at, heard, correct, note, context, dialect, source, tester, version, engine) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(new Date().toISOString(), f.heard, f.correct, f.note, f.context, f.dialect, f.source, f.tester, f.version, f.engine).run();
  return json(201, { ok: true });
}

// constant-time compare so the key can't be guessed byte by byte from response times
function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const COLS = ["at", "tester", "dialect", "source", "engine", "heard", "correct", "note", "context"];
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const csvCell = s => `"${String(s ?? "").replace(/"/g, '""')}"`;

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const key = url.searchParams.get("key") || "";
  if (!env.FEEDBACK_KEY || env.FEEDBACK_KEY.length < 24 || !same(key, env.FEEDBACK_KEY)) return json(401, { error: "key" });
  const { results } = await env.DB.prepare(`SELECT ${COLS.join(", ")} FROM feedback ORDER BY id DESC LIMIT 2000`).all();
  const head = { "cache-control": "no-store", "x-robots-tag": "noindex" };
  if (url.searchParams.get("format") === "csv") {
    const body = "\ufeff" + [COLS.join(","), ...results.map(r => COLS.map(c => csvCell(r[c])).join(","))].join("\n");
    return new Response(body, { headers: { ...head, "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=hams-feedback.csv" } });
  }
  const rows = results.map(r => `<tr>${COLS.map(c => `<td class="${c}">${esc(c === "at" ? String(r[c] ?? "").slice(0, 16).replace("T", " ") : r[c])}</td>`).join("")}</tr>`).join("");
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hams feedback</title><style>
body{font:15px/1.5 system-ui,sans-serif;margin:16px;background:#fbf9f1;color:#1c2220}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd7c2;padding:6px 8px;text-align:start;vertical-align:top}
th{font-size:12px;text-transform:uppercase;color:#4a524c}.heard{color:#a33;text-decoration:line-through}.correct{color:#1d6b3a;font-weight:700}
.heard,.correct,.note,.context{direction:rtl;unicode-bidi:plaintext}.at,.dialect,.source{white-space:nowrap;color:#4a524c;font-size:13px}
.wrap{overflow-x:auto}</style>
<h1>Hams feedback <small>(${results.length})</small></h1><p><a href="?key=${encodeURIComponent(key)}&format=csv">Download CSV</a></p>
<div class="wrap"><table><tr>${COLS.map(c => `<th>${c}</th>`).join("")}</tr>${rows}</table></div>`,
    { headers: { ...head, "content-type": "text/html; charset=utf-8" } });
}
