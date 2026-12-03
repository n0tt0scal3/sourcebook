// Sourcebook as a Claude connector: an MCP server (Streamable HTTP, JSON responses, no sessions) at /mcp,
// with its own OAuth 2.1 sign-in at /oauth/*. The same pattern as gh3 core's connector.
//
// How Claude gets in: Claude registers itself (/oauth/register), sends the person to /oauth/authorize, where they sign
// in with their Sourcebook login (or the studio password), and swaps the code it gets back for a token (/oauth/token).
// Only admins get through. Nothing is stored: client ids, codes and tokens are signed with a key derived from the
// server's own secret (users.json), and carry the person's sign-in version, so changing their password, signing them
// out on the People page, turning them off or moving them below admin ends Claude's access at its next call. Changing
// APP_PASSWORD does the same for the studio owner. CLAUDE_CONNECTOR=off in Render turns the whole thing off.
//
// Every tool is a call to Sourcebook's own /api as that person, so the same rules apply as on the screens. Claude's
// token works on /mcp only, never on /api directly. Some things stay on the screens on purpose, because they reach
// people outside the studio or can't be undone: deleting, people and passwords, emails, sending to the agent, backups.
"use strict";
const crypto = require("crypto");

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const VERSION = "0.1.0";
const PREFIX = "sbmcp";
const TTL = { client: 10 * 365 * 24 * 3600, state: 15 * 60, code: 5 * 60, access: 60 * 60, refresh: 30 * 24 * 3600, upload: 15 * 60 };
const CLAUDE_REDIRECTS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];
const STAGES = ["Concept", "Specified", "Approved", "Delivered", "Ordered"];
const TYPE_NAMES = { S: "Sofas", L: "Lounge chairs", C: "Dining chairs", T: "Stools & bar stools", B: "Benches & ottomans", K: "Coffee & side tables", D: "Dining tables", E: "Desks & consoles", G: "Storage & TV units", R: "Beds & nightstands", 1: "Office", H: "Lighting", P: "Plumbing fixtures", X: "Vanities", Z: "Mirrors", M: "Millwork", I: "Doors", N: "Stone", J: "Flooring", W: "Wall panelling & wood", Q: "Partition systems", V: "Glass products", Y: "Signage", A: "Decor & accessories", O: "Other", U: "Not sorted yet" };

const INSTRUCTIONS = `Sourcebook is the studio's interior sourcing app: projects, each with pieces (products and materials), finish and furniture schedules, an order schedule and a quotation, plus a studio-wide Sourcing library of supplier-catalogue images.
- A piece has a code (e.g. SF-1, CH-2, LT-3), a status, in order (stored as Concept, Specified, Approved, Delivered, Ordered; the app shows these as Under Review, For Pricing, Approved, Shop Drawing Review, Ordered, so use those names when talking to people; "Delivered" does not mean delivered), quantity and unit, a price (unitCost in CAD, or unitCostCNY in yuan when priceBase is "CNY"), lead time in weeks and a need-by date. finishSchedule / furnitureSchedule put it on those schedules.
- The quotation is the landed cost (products + freight, insurance, duty, brokerage, delivery) plus the sourcing service % and sales tax, worked out by Sourcebook; don't recalculate it, read it from list_projects or get_project.
- Library images are named CATEGORY_Catalogue_pPAGE_NN.jpg and always trace back to their catalogue PDF and page. Clients only see images an admin approved.
- Read before changing (get_project / get_piece), tell the person exactly what you will change, and change only what they agreed to. Everyone on the project sees changes straight away, clients included.`;

module.exports = function claudeConnector(ctx) {
  const off = /^(0|off|false|no)$/i.test(String(process.env.CLAUDE_CONNECTOR || "").trim());
  const key = () => crypto.createHmac("sha256", ctx.secret()).update("claude-connector-v1").digest();
  const mac = text => crypto.createHmac("sha256", key()).update(text).digest();
  const used = new Map(); // sign-in codes already swapped, until they would have expired anyway

  function sign(kind, data) {
    const payload = { ...data, k: kind, exp: Math.floor(Date.now() / 1000) + TTL[kind], n: crypto.randomBytes(9).toString("base64url") };
    const body = `${PREFIX}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
    return `${body}.${mac(body).toString("base64url")}`;
  }
  function read(kind, token) {
    const parts = String(token || "").split(".");
    if (parts.length !== 3 || parts[0] !== PREFIX) return null;
    const given = Buffer.from(parts[2], "base64url"), want = mac(`${parts[0]}.${parts[1]}`);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
    try { const t = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); return t.k === kind && t.exp > Date.now() / 1000 ? t : null; } catch (_) { return null; }
  }
  const pkce = v => crypto.createHash("sha256").update(String(v)).digest("base64url");
  const redirectOk = uri => {
    if (CLAUDE_REDIRECTS.includes(uri)) return true;
    try { const u = new URL(uri); return u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname) && !u.username && !u.password; } catch (_) { return false; }
  };
  const withQuery = (url, q) => { const u = new URL(url); for (const [k, v] of Object.entries(q)) if (v != null) u.searchParams.set(k, v); return u.toString(); };
  const base = req => String(process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`).replace(/\/+$/, "");
  // Who a token stands for, if they still may use Claude: an active admin with the same sign-in version.
  const verOf = u => u.id === "owner" ? ctx.ownerVer() : String(u.ver || 0);
  const allowed = u => !!u && u.role === "admin" && !u.disabled && !u.mustChange;
  function holder(t) {
    if (!t) return null;
    const u = ctx.findUser(t.u);
    return allowed(u) && verOf(u) === t.v ? u : null;
  }
  const redirect = (res, to) => { res.writeHead(302, { Location: to, "Cache-Control": "no-store" }); res.end(); };
  const json = (res, code, body, headers = {}) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }); res.end(JSON.stringify(body)); };
  const forget = () => { const now = Date.now() / 1000; for (const [n, exp] of used) if (exp < now) used.delete(n); };

  return async function handle(req, res, p) {
    const isOauth = p.startsWith("/oauth/") || p.startsWith("/.well-known/oauth-");
    const isUpload = p.startsWith("/mcp/upload/");
    if (p !== "/mcp" && !isOauth && !isUpload) return false;
    if (off) { json(res, 404, { error: "The Claude connector is turned off on this server (CLAUDE_CONNECTOR)." }); return true; }
    const B = base(req);
    const protectedResource = { resource: `${B}/mcp`, authorization_servers: [B], bearer_methods_supported: ["header"], scopes_supported: ["sourcebook"], resource_name: "Sourcebook" };

    if (req.method === "GET" && (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp")) { json(res, 200, protectedResource); return true; }
    if (req.method === "GET" && p === "/.well-known/oauth-authorization-server") {
      json(res, 200, { issuer: B, authorization_endpoint: `${B}/oauth/authorize`, token_endpoint: `${B}/oauth/token`, registration_endpoint: `${B}/oauth/register`,
        response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["sourcebook"] });
      return true;
    }

    // Dynamic client registration (RFC 7591). The client id is the signed list of its redirect addresses, so nothing is stored.
    if (p === "/oauth/register" && req.method === "POST") {
      let b = {}; try { b = JSON.parse((await ctx.readBody(req, 10000)).toString("utf8") || "{}"); } catch (_) {}
      const uris = b.redirect_uris;
      if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(u => typeof u === "string")) { json(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris is required" }); return true; }
      const bad = uris.filter(u => !redirectOk(u));
      if (bad.length) { json(res, 400, { error: "invalid_redirect_uri", error_description: `Not a Claude address: ${bad.join(", ")}` }); return true; }
      const name = typeof b.client_name === "string" ? b.client_name.slice(0, 80) : "Claude";
      json(res, 201, { client_id: sign("client", { ru: uris, nm: name }), client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
      return true;
    }

    // The person signs in here, in their browser, and allows Claude in.
    if (p === "/oauth/authorize" && (req.method === "GET" || req.method === "POST")) {
      let q, pending;
      if (req.method === "GET") {
        q = Object.fromEntries(new URL(req.url, "http://x").searchParams);
        const c = read("client", q.client_id), ru = String(q.redirect_uri || "");
        // Never send the person on to an address we can't vouch for.
        if (!c) return page(res, 400, { error: "client" }), true;
        if (!c.ru.includes(ru)) return page(res, 400, { error: "redirect" }), true;
        if (q.response_type !== "code") return redirect(res, withQuery(ru, { error: "unsupported_response_type", state: q.state })), true;
        if (!q.code_challenge || q.code_challenge_method !== "S256") return redirect(res, withQuery(ru, { error: "invalid_request", error_description: "PKCE with S256 is required", state: q.state })), true;
        pending = sign("state", { cid: q.client_id, ru, cc: q.code_challenge, ...(q.state ? { st: q.state } : {}) });
        const me = ctx.currentUser(req);
        return page(res, 200, { pending, me: allowed(me) ? me : null }), true;
      }
      const form = new URLSearchParams((await ctx.readBody(req, 10000)).toString("utf8"));
      const st = read("state", form.get("pending"));
      if (!st) return page(res, 400, { error: "expired" }), true;
      const back = params => redirect(res, withQuery(st.ru, { ...params, state: st.st }));
      if (form.get("go") === "cancel") return back({ error: "access_denied", error_description: "Cancelled in Sourcebook" }), true;
      let who = null;
      if (form.get("go") === "session") who = ctx.currentUser(req);
      else who = ctx.signIn(String(form.get("email") || ""), String(form.get("password") || ""));
      if (!who) { await new Promise(r => setTimeout(r, 400)); return page(res, 401, { pending: form.get("pending"), error: "password" }), true; }
      if (who.mustChange) return page(res, 403, { pending: form.get("pending"), error: "change" }), true;
      if (!allowed(who)) return page(res, 403, { pending: form.get("pending"), error: "admin" }), true;
      back({ code: sign("code", { cid: st.cid, ru: st.ru, cc: st.cc, u: who.id, v: verOf(who) }) });
      return true;
    }

    if (p === "/oauth/token" && req.method === "POST") {
      const raw = (await ctx.readBody(req, 10000)).toString("utf8");
      let b; try { b = /^\s*\{/.test(raw) ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw)); } catch (_) { b = {}; }
      const fail = (error, description) => { json(res, 400, { error, error_description: description }); return true; };
      let t;
      if (b.grant_type === "authorization_code") {
        t = read("code", b.code);
        if (!t || used.has(t.n)) return fail("invalid_grant", "The code is unknown, used or expired");
        if (b.client_id && b.client_id !== t.cid) return fail("invalid_grant", "The code was issued to another client");
        if (b.redirect_uri && b.redirect_uri !== t.ru) return fail("invalid_grant", "redirect_uri does not match");
        if (!b.code_verifier || pkce(b.code_verifier) !== t.cc) return fail("invalid_grant", "PKCE check failed");
        forget(); used.set(t.n, t.exp);
      } else if (b.grant_type === "refresh_token") {
        t = read("refresh", b.refresh_token);
        if (!t) return fail("invalid_grant", "The refresh token is unknown or expired");
        if (b.client_id && b.client_id !== t.cid) return fail("invalid_grant", "The refresh token was issued to another client");
      } else return fail("unsupported_grant_type", "Use authorization_code or refresh_token");
      // Still an active admin with the same password? Otherwise Claude is signed out.
      if (!holder(t)) return fail("invalid_grant", "Only an admin can connect Claude to Sourcebook. Sign in again.");
      const who = { u: t.u, v: t.v, cid: t.cid };
      json(res, 200, { access_token: sign("access", who), token_type: "Bearer", expires_in: TTL.access, refresh_token: sign("refresh", who), scope: "sourcebook" });
      return true;
    }

    // A file for attach_file, sent to the one-time address the tool gave out. The address itself is the permission:
    // it names the person, project, piece and file type, expires after 15 minutes and works once.
    if (isUpload) {
      if (req.method !== "PUT" && req.method !== "POST") { json(res, 405, { error: "Use PUT" }, { Allow: "PUT, POST" }); return true; }
      if (req.headers.origin) { json(res, 403, { error: "Origin not allowed" }); return true; }
      const t = read("upload", p.slice("/mcp/upload/".length));
      forget();
      if (!t || used.has(t.n)) { json(res, 410, { error: "This upload address is unknown, used or expired. Ask attach_file for a new one." }); return true; }
      const me = holder(t);
      if (!me) { json(res, 401, { error: "Only an admin can attach files through Claude. Connect Sourcebook again." }); return true; }
      let buf;
      try { buf = await ctx.readBody(req, MAX_FILE); } catch (_) { json(res, 413, { error: `That file is over ${MAX_FILE / 1048576} MB.` }); return true; }
      used.set(t.n, t.exp);
      const call = caller(ctx, me, req); call.base = B;
      try { json(res, 200, await attach(call, t.a, buf)); }
      catch (e) { used.delete(t.n); json(res, e instanceof ToolError ? 400 : 500, { error: e instanceof ToolError ? e.message : "Sourcebook couldn't attach it: " + e.message }); }
      return true;
    }

    if (p === "/mcp") {
      // A web page must not reach the connector through someone's browser.
      const origin = req.headers.origin;
      if (origin && origin !== B) { json(res, 403, { error: "Origin not allowed" }); return true; }
      const h = String(req.headers.authorization || "");
      const me = h.startsWith("Bearer ") ? holder(read("access", h.slice(7).trim())) : null;
      if (!me) { json(res, 401, { error: "Connect Sourcebook in Claude and sign in." }, { "WWW-Authenticate": `Bearer resource_metadata="${B}/.well-known/oauth-protected-resource"` }); return true; }
      if (req.method !== "POST") { json(res, 405, { error: "Use POST" }, { Allow: "POST" }); return true; }
      let body;
      try { body = JSON.parse((await ctx.readBody(req, 200 * 1024)).toString("utf8")); } catch (_) { json(res, 400, rpcError(null, -32700, "Parse error")); return true; }
      const call = caller(ctx, me, req); call.base = B;
      call.uploadUrl = a => `${B}/mcp/upload/${sign("upload", { u: me.id, v: verOf(me), a })}`;
      const one = m => handleOne(m, call);
      if (Array.isArray(body)) { const out = (await Promise.all(body.map(one))).filter(Boolean); if (out.length) json(res, 200, out); else { res.writeHead(202); res.end(); } return true; }
      if (!body || typeof body !== "object") { json(res, 400, rpcError(null, -32700, "Parse error")); return true; }
      const out = await one(body);
      if (out) json(res, 200, out); else { res.writeHead(202); res.end(); }
      return true;
    }
    json(res, 404, { error: "not_found" });
    return true;
  };
};

/* ---------------- calling Sourcebook's own API as the person ---------------- */
function caller(ctx, me, req) {
  const port = req.socket.localPort || ctx.port;
  const cookie = `sb_session=${ctx.tokenFor(me)}`;
  // body: JSON, or { buf, type } to send a file as it is.
  const call = async (method, path, body, raw) => {
    const file = body && Buffer.isBuffer(body.buf);
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Cookie: cookie, ...(body !== undefined ? { "Content-Type": file ? body.type : "application/json" } : {}) }, ...(body !== undefined ? { body: file ? body.buf : JSON.stringify(body) } : {}) });
    if (raw) return { status: r.status, type: r.headers.get("content-type") || "", buf: Buffer.from(await r.arrayBuffer()) };
    const text = await r.text(); let data = text; try { data = JSON.parse(text); } catch (_) {}
    return { status: r.status, data };
  };
  call.ctx = ctx;
  return call;
}

/* ---------------- tools ---------------- */
const str = d => ({ type: "string", description: d });
const num = d => ({ type: "number", description: d });
const bool = d => ({ type: "boolean", description: d });
const projectArg = str("Project id (from list_projects) or its exact name, e.g. \"Spoletto\"");
const pieceArg = str("Piece id, or its code as shown in Sourcebook, e.g. \"SF-1\"");
class ToolError extends Error {}
const ok = r => { if (r.status >= 400) throw new ToolError(`${r.status}: ${errText(r.data)}`); return r.data; };
const errText = d => typeof d === "string" ? d.slice(0, 400) : d && (d.message || d.error || d.code) ? String(d.message || d.error || d.code) : JSON.stringify(d).slice(0, 400);
const enc = encodeURIComponent;

async function projects(call) { return ok(await call("GET", "/api/projects")).projects || []; }
async function findProject(call, q) {
  const s = String(q || "").trim(); if (!s) throw new ToolError("Say which project.");
  const all = await projects(call);
  const hit = all.find(x => x.id === s) || all.filter(x => x.name.toLowerCase() === s.toLowerCase()).at(0)
    || (() => { const l = all.filter(x => x.name.toLowerCase().includes(s.toLowerCase())); return l.length === 1 ? l[0] : null; })();
  if (!hit) throw new ToolError(`No single project matches "${s}". Projects: ${all.map(x => `${x.name} (${x.id})`).join(", ")}`);
  return hit;
}
async function pieces(call, pid) { return (ok(await call("GET", `/api/db/col?path=${enc(`projects/${pid}/items`)}`)).docs || []).map(d => ({ id: d.id, ...d.data })); }
async function findPiece(call, pid, q) {
  const s = String(q || "").trim(), all = await pieces(call, pid);
  const hit = all.find(x => x.id === s) || all.filter(x => String(x.code || "").toUpperCase() === s.toUpperCase()).at(0);
  if (!hit) throw new ToolError(`No piece "${s}" in this project. Codes: ${all.map(x => x.code).filter(Boolean).join(", ") || "none"}`);
  return hit;
}
const PIECE_SUMMARY = ["code", "name", "category", "supplier", "product", "modelCode", "zone", "qty", "unit", "priceBase", "unitCost", "unitCostCNY", "dutyRate", "status", "leadWeeks", "needBy", "custom", "finishSchedule", "furnitureSchedule", "dims"];
function summary(it) {
  const o = { id: it.id }; for (const k of PIECE_SUMMARY) if (it[k] !== undefined && it[k] !== null && it[k] !== "") o[k] = it[k];
  if (it.clientReview) o.clientReview = it.clientReview.state;
  if (it.libSource?.file) o.libraryFile = it.libSource.file;
  if (it.photo) o.hasPhoto = true;
  if (Array.isArray(it.rfis) && it.rfis.length) o.rfis = it.rfis.length;
  return o;
}
const byCode = (a, b) => String(a.code || "").localeCompare(String(b.code || ""), "en", { numeric: true });
async function library(call) { const d = ok(await call("GET", "/lib/data.json")); return typeof d === "string" ? JSON.parse(d) : d; }
async function doc(call, path) { const r = ok(await call("GET", `/api/db/doc?path=${enc(path)}`)); return r.exists ? r.data : null; }
async function approvals(call) { const m = new Map(); for (const d of ok(await call("GET", "/api/db/col?path=library")).docs || []) m.set(d.id, new Set((d.data?.on || []).map(Number))); return m; }
function catName(call, lib, meta, sup) {
  const S = lib.sups[sup] || {}, L = call.ctx.libLabel[sup] || S.label || [sup, ""], e = meta?.c?.[sup];
  return e && (e.name || e.sub) ? [e.name || L[0], e.sub || ""].filter(Boolean).join(" · ") : [L[0], L[1]].filter(Boolean).join(" · ");
}
const keyOf = file => { const m = String(file).match(/_p(\d+)_(\d+)\.jpg$/); return m ? Number(m[1]) * 100 + Number(m[2]) : -1; };

// Fields Claude may change on a piece, and how to check them.
const PIECE_FIELDS = {
  name: str("Name"), description: str("Description"), code: str("Code, e.g. SF-1"), category: str("Category, e.g. Furniture, Lighting, Stone, Finishes"),
  supplier: str("Supplier"), product: str("Product or collection"), modelCode: str("Supplier's model code"), zone: str("Room or zone"),
  qty: num("Quantity"), unit: str("Unit, e.g. ea, m2, lm"), priceBase: { type: "string", enum: ["CAD", "CNY"], description: "Which price is the source: CAD (unitCost) or CNY (unitCostCNY)" },
  unitCost: num("Unit price in CAD, before tax"), unitCostCNY: num("Unit price in yuan (¥)"), dutyRate: num("Duty %, overrides the project's default"), hsCode: str("HS code for duty"),
  status: { type: "string", enum: STAGES, description: "Stage. Shown in the app as: in order: Concept = Under Review, Specified = For Pricing, Approved, Delivered = Shop Drawing Review, Ordered" }, leadWeeks: num("Lead time in weeks"), needBy: str("Need-by date, YYYY-MM-DD; empty clears it"),
  dims: str("Dimensions"), finishName: str("Finish name"), application: str("Where it's used"), upholstery: str("Upholstery"), frameFinish: str("Frame finish"),
  notes: str("Internal notes (never shown to clients)"), custom: bool("Custom piece (uses the custom sourcing rate)"),
  finishSchedule: bool("Show on the finish schedule"), furnitureSchedule: bool("Show on the furniture schedule"),
};
function cleanFields(f) {
  if (!f || typeof f !== "object" || Array.isArray(f)) throw new ToolError("fields must be an object, e.g. {\"qty\": 4, \"status\": \"Specified\"}");
  const out = {}, bad = [];
  for (const [k, v] of Object.entries(f)) {
    const s = PIECE_FIELDS[k]; if (!s) { bad.push(k); continue; }
    if (v === null) { out[k] = null; continue; }
    if (s.type === "number") { const n = typeof v === "string" && v.trim() === "" ? null : Number(v); if (n !== null && !Number.isFinite(n)) throw new ToolError(`${k} must be a number`); out[k] = n; }
    else if (s.type === "boolean") { if (typeof v !== "boolean") throw new ToolError(`${k} must be true or false`); out[k] = v; }
    else { const t = String(v).slice(0, 4000); if (s.enum && !s.enum.includes(t)) throw new ToolError(`${k} must be one of ${s.enum.join(", ")}`); if (k === "needBy" && t && !/^\d{4}-\d{2}-\d{2}$/.test(t)) throw new ToolError("needBy must be YYYY-MM-DD"); out[k] = k === "needBy" && !t ? null : t; }
  }
  if (bad.length) throw new ToolError(`Claude can't change ${bad.join(", ")}. Fields it can change: ${Object.keys(PIECE_FIELDS).join(", ")}`);
  if (!Object.keys(out).length) throw new ToolError("Nothing to change.");
  return out;
}

// Attachments on a piece ("Drawings & references" on its card): the file is stored like any upload (/api/assets) and listed
// in the piece's refs, exactly as dropping it on that section in Sourcebook does.
const MAX_FILE = 25 * 1024 * 1024, MAX_INLINE = 140 * 1024;
const REF_KINDS = ["Drawing", "Spec sheet", "Shop dwg", "Sample", "Quote"];
const FILE_TYPES = { pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", dwg: "application/acad", dxf: "application/dxf" };
const TYPE_LABEL = { "application/pdf": "PDF", "application/acad": "DWG", "application/dxf": "DXF" };
const fileType = name => FILE_TYPES[String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]] || null;
const sameRef = (r, s) => { const k = String(s).trim().toLowerCase(); return [r.no, r.title].some(v => v && String(v).trim().toLowerCase() === k); };
function sniff(buf, type) {
  const h = buf.subarray(0, 12);
  const okay = type === "application/pdf" ? h.subarray(0, 5).toString("latin1") === "%PDF-"
    : type === "image/png" ? h[0] === 0x89 && h.subarray(1, 4).toString("latin1") === "PNG"
    : type === "image/jpeg" ? h[0] === 0xff && h[1] === 0xd8
    : type === "image/gif" ? h.subarray(0, 4).toString("latin1") === "GIF8"
    : type === "image/webp" ? h.subarray(0, 4).toString("latin1") === "RIFF" && h.subarray(8, 12).toString("latin1") === "WEBP"
    : type === "application/acad" ? /^AC10\d\d$/.test(h.subarray(0, 6).toString("latin1"))
    : type === "application/dxf" ? /^(\uFEFF)?\s*0\s*[\r\n]+\s*(SECTION|999)/.test(buf.subarray(0, 200).toString("latin1")) || buf.subarray(0, 18).toString("latin1") === "AutoCAD Binary DXF" : false;
  if (!okay) throw new ToolError(`That file isn't a ${TYPE_LABEL[type] || type.split("/")[1].toUpperCase()}.`);
}
// What attach_file was asked to do, checked before any upload address is handed out.
async function attachPlan(a, call) {
  const x = await findProject(call, a.project), it = await findPiece(call, x.id, a.piece);
  const fileName = String(a.fileName || "").trim().slice(0, 200), type = fileType(fileName);
  if (!type) throw new ToolError("fileName must end in .pdf, .dwg, .dxf, .jpg, .png, .webp or .gif.");
  const kind = a.kind == null || a.kind === "" ? (/^image\//.test(type) ? "Spec sheet" : "Drawing") : String(a.kind);
  if (!REF_KINDS.includes(kind)) throw new ToolError(`kind must be one of ${REF_KINDS.join(", ")}`);
  const replace = a.replace == null || a.replace === "" ? null : String(a.replace).slice(0, 200);
  if (replace && !(it.refs || []).some(r => sameRef(r, replace))) throw new ToolError(`${it.code || "That piece"} has no attachment numbered or titled "${replace}". It has: ${(it.refs || []).map(r => [r.no, r.title].filter(Boolean).join(" · ")).join("; ") || "none"}`);
  return { p: x.id, i: it.id, f: fileName, t: type, k: kind, no: String(a.no || "").trim().slice(0, 80), ti: (String(a.title || "").trim() || fileName.replace(/\.[a-z0-9]+$/i, "")).slice(0, 200), ...(replace ? { r: replace } : {}) };
}
// Store the file and list it on the piece. Read the piece again just before writing, so nothing added meanwhile is lost.
async function attach(call, plan, buf) {
  if (!buf.length) throw new ToolError("The file is empty.");
  sniff(buf, plan.t);
  const up = ok(await call("POST", "/api/assets", { buf, type: plan.t }));
  const it = await findPiece(call, plan.p, plan.i);
  const ref = { kind: plan.k, no: plan.no, title: plan.ti, url: null, asset: up.id, mime: plan.t };
  const refs = (it.refs || []).slice();
  let replaced = null;
  if (plan.r) {
    // A sheet often has a PDF and a DWG under one number: swap the one of the same file type.
    const hits = refs.map((r, i) => sameRef(r, plan.r) ? i : -1).filter(i => i >= 0);
    const at = hits.find(i => refs[i].mime === plan.t) ?? hits[0] ?? -1;
    if (at < 0) throw new ToolError(`The attachment "${plan.r}" is no longer on ${it.code || "that piece"}.`);
    replaced = refs[at]; refs[at] = ref;
  } else refs.push(ref);
  ok(await call("POST", "/api/db/update", { path: `projects/${plan.p}/items/${plan.i}`, data: { refs } }));
  return { project: plan.p, piece: it.code || it.id, attached: { ...ref, sizeBytes: up.sizeBytes, url: `${call.base || ""}${up.url}` },
    ...(replaced ? { replaced: { kind: replaced.kind, no: replaced.no, title: replaced.title } } : {}), attachments: refs.length, link: `${call.base || ""}/p/${enc(plan.p)}` };
}

const TOOLS = [
  { name: "whoami", title: "Who am I", readOnly: true, description: "The Sourcebook login Claude is acting as.", properties: {},
    run: async (_a, call) => ok(await call("GET", "/api/me")) },
  { name: "list_projects", title: "List projects", readOnly: true,
    description: "Every project: id, name, client, location, phase, number of pieces, pieces at each stage, overdue orders, and the quotation total (CAD, incl. tax).", properties: {},
    run: async (_a, call) => (await projects(call)).map(x => ({ id: x.id, name: x.name, client: x.client, location: x.location, phase: x.phase, archived: x.archived || undefined,
      startedBy: x.by?.name, updated: x.updated, pieces: x.counts?.items, priced: x.counts?.priced, images: x.counts?.images, drawings: x.counts?.drawings, decisions: x.counts?.decisions,
      stages: x.stages, ordersOverdue: x.overdue, ordersDueIn3Weeks: x.dueSoon, quotationCAD: x.quote?.cad != null ? Math.round(x.quote.cad * 100) / 100 : undefined })) },
  { name: "get_project", title: "Get a project", readOnly: true,
    description: "One project: its details and quotation settings (freight, duty, sourcing service %, exchange rate, tax), every piece in summary (code, name, supplier, qty, price, stage, lead time, need-by), and the decisions log. Use get_piece for one piece in full.",
    properties: { project: projectArg }, required: ["project"],
    run: async (a, call) => {
      const x = await findProject(call, a.project), pid = x.id;
      const [main, list, dec] = await Promise.all([doc(call, `projects/${pid}/project/main`), pieces(call, pid), call("GET", `/api/db/col?path=${enc(`projects/${pid}/decisions`)}`)]);
      const { lastImport, cover, ...details } = main || {};
      return { id: pid, ...details, quotationCAD: x.quote?.cad, stages: x.stages, ordersOverdue: x.overdue, ordersDueIn3Weeks: x.dueSoon,
        pieces: list.sort(byCode).map(summary), decisions: (ok(dec).docs || []).map(d => ({ id: d.id, ...d.data })) };
    } },
  { name: "get_piece", title: "Get a piece", readOnly: true,
    description: "One piece in full: every field, its specification and reference links, client review, supplier RFIs, comments, and which library image it came from.",
    properties: { project: projectArg, piece: pieceArg }, required: ["project", "piece"],
    run: async (a, call) => {
      const x = await findProject(call, a.project), it = await findPiece(call, x.id, a.piece);
      const { chg, match, pendingSetup, photoFit, color, material, ...o } = it;
      const com = ok(await call("GET", `/api/db/col?path=${enc(`projects/${x.id}/comments`)}`)).docs || [];
      return { project: x.id, ...o, comments: com.filter(d => d.data?.itemId === it.id).map(d => ({ by: d.data.name, role: d.data.role, at: d.data.at, text: d.data.text })) };
    } },
  { name: "list_catalogues", title: "List library catalogues", readOnly: true,
    description: "The Sourcing library's catalogues: id, name, category, source PDF, pages, images, and how many images are approved (clients only see approved ones).", properties: {},
    run: async (_a, call) => {
      const [lib, on, meta] = await Promise.all([library(call), approvals(call), doc(call, "librarymeta/main")]);
      return Object.entries(lib.sups).map(([sup, S]) => ({ id: sup, name: catName(call, lib, meta, sup), category: S.cat, pdf: S.pdf, pages: S.pages, images: S.n, approved: on.get(sup)?.size || 0 }))
        .sort((p, q) => p.name.localeCompare(q.name));
    } },
  { name: "search_library", title: "Search the Sourcing library", readOnly: true,
    description: "Find library images by words in the catalogue text (English or Chinese, e.g. \"marble\", \"沙发\"), model code (e.g. \"DA01\"), product type, or catalogue. Every word must match. Returns each image's file name (use it with view_image and add_library_item), catalogue, page, model codes, type, whether it's approved, and the catalogue text around it.",
    properties: { query: str("Words or a model code; leave out to list a catalogue or type"), catalogue: str("Catalogue id from list_catalogues"),
      type: { type: "string", enum: Object.values(TYPE_NAMES), description: "Product type" }, approvedOnly: bool("Only images approved for clients (default false)"), limit: num("Up to how many (default 20, at most 100)") },
    run: async (a, call) => {
      const [lib, on, meta] = await Promise.all([library(call), approvals(call), doc(call, "librarymeta/main")]);
      const words = String(a.query || "").toLowerCase().split(/\s+/).filter(Boolean);
      const tcode = a.type ? Object.keys(TYPE_NAMES).find(k => TYPE_NAMES[k] === a.type) : null;
      const names = new Map(Object.keys(lib.sups).map(s => [s, catName(call, lib, meta, s)]));
      const hits = lib.items.filter(x => {
        if (a.catalogue && x[1] !== a.catalogue) return false;
        if (tcode && (x[7] || "U") !== tcode) return false;
        if (a.approvedOnly && !on.get(x[1])?.has(keyOf(x[0]))) return false;
        if (!words.length) return true;
        const hay = `${x[0]} ${x[3] || ""} ${x[4] || ""} ${names.get(x[1]) || ""} ${TYPE_NAMES[x[7]] || ""}`.toLowerCase();
        return words.every(w => hay.includes(w));
      });
      const limit = Math.min(100, Math.max(1, Number(a.limit) || 20));
      return { total: hits.length, shown: Math.min(limit, hits.length), images: hits.slice(0, limit).map(x => ({ file: x[0], catalogue: x[1], catalogueName: names.get(x[1]), page: x[2],
        codes: String(x[3] || "").split(" ").filter(Boolean), type: TYPE_NAMES[x[7] || "U"] || x[7], approved: !!on.get(x[1])?.has(keyOf(x[0])), text: String(x[4] || "").replace(/\s+/g, " ").slice(0, 240) })) };
    } },
  { name: "view_image", title: "Look at an image", readOnly: true,
    description: "See a picture: a library image (give file), or a piece's photo (give project and piece). Library images are shown full size where the studio uploaded the full-size copies.",
    properties: { file: str("Library image file name from search_library"), project: projectArg, piece: pieceArg },
    run: async (a, call) => {
      let r;
      if (a.file) {
        const f = String(a.file); if (!/^[A-Za-z0-9_.-]+\.jpg$/.test(f)) throw new ToolError("That isn't a library file name.");
        const full = ok(await call("GET", "/api/library/full")).files || [];
        r = await call("GET", `/lib/${full.includes(f) ? "full" : "thumb"}/${enc(f)}`, undefined, true);
        if (r.status >= 400) throw new ToolError("There's no stored copy of that image to show here (the studio hasn't uploaded its full-size images yet). It can still be opened in Sourcebook.");
      } else if (a.project && a.piece) {
        const x = await findProject(call, a.project), it = await findPiece(call, x.id, a.piece);
        if (!it.photo) throw new ToolError(`${it.code || "That piece"} has no photo.`);
        r = await call("GET", `/_blob/${enc(it.photo)}`, undefined, true);
        if (r.status >= 400) throw new ToolError("The photo couldn't be read.");
      } else throw new ToolError("Give a library file, or a project and piece.");
      const mime = r.type.split(";")[0];
      if (!/^image\/(jpeg|png|webp|gif)$/.test(mime)) throw new ToolError("That file isn't an image.");
      if (r.buf.length > 4.5e6) throw new ToolError("That image is too large to show here.");
      return { image: { type: "image", data: r.buf.toString("base64"), mimeType: mime } };
    } },
  { name: "list_sourcing_requests", title: "List TBS requests", readOnly: true,
    description: "The \"Have something you want?\" (TBS) requests sent to the studio: what was asked for, from which project, by whom, and where each one stands.", properties: {},
    run: async (_a, call) => (ok(await call("GET", "/api/sourcing")).requests || []).map(({ photo, file, chg, ...o }) => ({ ...o, hasPhoto: !!photo })) },
  { name: "add_library_item", title: "Add a library image to a project", destructive: false,
    description: "Add a library image to a project as a new piece (Under Review stage, stored as Concept), with its photo, model code, supplier and a link to its catalogue page. If the project already has that image, the existing piece is returned unless again=true.",
    properties: { project: projectArg, file: str("Library image file name from search_library"), again: bool("Add it once more as its own piece (e.g. the same chair in two rooms)") }, required: ["project", "file"],
    run: async (a, call) => {
      const x = await findProject(call, a.project);
      const r = ok(await call("POST", "/api/library/add", { project: x.id, file: String(a.file), ...(a.again === true ? { again: true } : {}) }));
      return { project: x.id, ...r, link: `${call.base}/p/${enc(x.id)}` };
    } },
  { name: "attach_file", title: "Attach a drawing or file to a piece", destructive: false,
    description: "Add a PDF, CAD drawing (DWG, DXF) or image to a piece's \"Drawings & references\" section (on its product card), the same as dropping it there in Sourcebook. Read the piece with get_piece first and tell the person what you'll attach. "
      + "Small files (up to 140 KB) can be sent inline as base64 in data. Otherwise leave data out: the result gives a one-time uploadUrl (15 minutes) to PUT the file's bytes to, e.g. curl -T \"file.pdf\" \"<uploadUrl>\"; the file is attached when that upload finishes and its response says so. "
      + "replace swaps an existing attachment (matched by its number or title, e.g. an older revision) for the new file instead of adding another; the old file stays stored but leaves the list.",
    properties: { project: projectArg, piece: pieceArg, fileName: str("File name with extension, e.g. \"BR-11 Leaded Glass Cartoon (Rev 2).pdf\". .pdf, .dwg, .dxf, .jpg, .png, .webp or .gif"),
      kind: { type: "string", enum: REF_KINDS, description: "What it is. Default: Drawing for a PDF, DWG or DXF, Spec sheet for an image" },
      no: str("Sheet or reference number, e.g. \"BR-11\""), title: str("Title shown on the card; default is the file name without its extension"),
      replace: str("Number or title of an existing attachment on this piece to replace"),
      data: str("The file as base64, only for files up to 140 KB") },
    required: ["project", "piece", "fileName"],
    run: async (a, call) => {
      const plan = await attachPlan(a, call);
      if (a.data != null && a.data !== "") {
        const buf = Buffer.from(String(a.data).replace(/^data:[^,]*,/, ""), "base64");
        if (buf.length > MAX_INLINE) throw new ToolError("That file is too big to send inline. Leave data out and upload it to the uploadUrl instead.");
        return attach(call, plan, buf);
      }
      return { project: plan.p, piece: a.piece, fileName: plan.f, contentType: plan.t, kind: plan.k, no: plan.no, title: plan.ti, ...(plan.r ? { replaces: plan.r } : {}),
        uploadUrl: call.uploadUrl(plan), method: "PUT", expiresInMinutes: TTL.upload / 60, maxMB: MAX_FILE / 1048576,
        next: `Send the file's bytes to uploadUrl, e.g. curl -sS -T "${plan.f.replace(/"/g, "")}" "<uploadUrl>". It's attached when that returns 200. Nothing is attached until then.` };
    } },
  { name: "update_piece", title: "Change a piece", destructive: false,
    description: `Change fields on one piece. Read it with get_piece first and tell the person what you'll change. Allowed fields: ${Object.keys(PIECE_FIELDS).join(", ")}. A null value clears a field.`,
    properties: { project: projectArg, piece: pieceArg, fields: { type: "object", description: "Fields to change, e.g. {\"qty\": 4, \"status\": \"Specified\"}", properties: PIECE_FIELDS, additionalProperties: false } }, required: ["project", "piece", "fields"],
    run: async (a, call) => {
      const x = await findProject(call, a.project), it = await findPiece(call, x.id, a.piece), fields = cleanFields(a.fields);
      ok(await call("POST", "/api/db/update", { path: `projects/${x.id}/items/${it.id}`, data: fields }));
      const after = await findPiece(call, x.id, it.id);
      return { project: x.id, changed: Object.keys(fields), piece: summary(after) };
    } },
];

function toolList() {
  return TOOLS.map(t => ({ name: t.name, title: t.title, description: t.description,
    inputSchema: { type: "object", properties: t.properties, ...(t.required ? { required: t.required } : {}), additionalProperties: false },
    annotations: { title: t.title, readOnlyHint: !!t.readOnly, destructiveHint: !t.readOnly && t.destructive !== false, idempotentHint: !!t.readOnly, openWorldHint: false } }));
}
async function callTool(name, args, call) {
  const t = TOOLS.find(x => x.name === name); if (!t) return null;
  const a = args && typeof args === "object" ? args : {};
  const missing = (t.required || []).filter(k => a[k] === undefined || a[k] === "");
  if (missing.length) return { content: [{ type: "text", text: `Missing: ${missing.join(", ")}` }], isError: true };
  try {
    const out = await t.run(a, call);
    if (out && out.image) return { content: [out.image] };
    return { content: [{ type: "text", text: JSON.stringify(out) }] };
  } catch (e) {
    if (e instanceof ToolError) return { content: [{ type: "text", text: e.message }], isError: true };
    console.error("mcp tool", name, e.message);
    return { content: [{ type: "text", text: "Sourcebook couldn't do that: " + e.message }], isError: true };
  }
}
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
async function handleOne(m, call) {
  if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") return rpcError(null, -32600, "Invalid request");
  if (m.id === undefined || m.id === null || typeof m.method !== "string") return null; // notifications and responses need no answer
  const done = result => ({ jsonrpc: "2.0", id: m.id, result });
  switch (m.method) {
    case "initialize": {
      const asked = String(m.params?.protocolVersion || "");
      return done({ protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[1], capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "sourcebook", title: "Sourcebook", version: VERSION }, instructions: INSTRUCTIONS });
    }
    case "ping": return done({});
    case "tools/list": return done({ tools: toolList() });
    case "tools/call": { const r = await callTool(m.params?.name, m.params?.arguments, call); return r ? done(r) : rpcError(m.id, -32602, `Unknown tool ${String(m.params?.name)}`); }
    case "resources/list": return done({ resources: [] });
    case "prompts/list": return done({ prompts: [] });
    default: return rpcError(m.id, -32601, `Method not found: ${m.method}`);
  }
}

/* ---------------- the sign-in page Claude sends the person to (English and Chinese) ---------------- */
function page(res, status, { pending, me, error }) {
  const L = (en, zh) => `<span data-en>${en}</span><span data-zh>${zh}</span>`;
  const esc = v => String(v || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const E = {
    client: ["Claude's sign-in link isn't recognised. Remove Sourcebook from Claude's connectors and add it again.", "无法识别 Claude 的登录链接。请在 Claude 的连接器中移除选材手册，然后重新添加。"],
    redirect: ["That return address wasn't registered by Claude. Remove Sourcebook from Claude's connectors and add it again.", "该返回地址未由 Claude 注册。请在 Claude 的连接器中移除选材手册，然后重新添加。"],
    expired: ["This sign-in took too long. Start again from Claude.", "登录超时。请从 Claude 重新开始。"],
    password: ["That sign-in and password don't match.", "登录名与密码不匹配。"],
    change: ["You're still on a temporary password. Open Sourcebook, choose your own, then connect again.", "您仍在使用临时密码。请先打开选材手册设置您自己的密码，然后重新连接。"],
    admin: ["Only admins can connect Claude to Sourcebook.", "只有管理员可以将 Claude 连接到选材手册。"],
  }[error];
  const hidden = pending ? `<input type="hidden" name="pending" value="${esc(pending)}">` : "";
  const form = !pending ? "" : me
    ? `<p class="lead">${L(`Signed in as <b>${esc(me.name || "Studio owner")}</b>.`, `已登录为 <b>${esc(me.name || "工作室负责人")}</b>。`)}</p>
<form method="post" action="/oauth/authorize">${hidden}<button name="go" value="session">${L("Allow Claude", "允许 Claude")}</button><button name="go" value="cancel" class="alt">${L("Cancel", "取消")}</button></form>`
    : `<form method="post" action="/oauth/authorize">${hidden}<label for="em">${L("Email or WeChat ID", "邮箱或微信号")}</label><input id="em" name="email" type="text" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" autofocus>
<label for="pw" style="margin-top:18px">${L("Password", "密码")}</label><input id="pw" name="password" type="password" autocomplete="current-password" required>
<button name="go" value="signin">${L("Sign in and allow Claude", "登录并允许 Claude")}</button><button name="go" value="cancel" class="alt" formnovalidate>${L("Cancel", "取消")}</button>
<p class="note">${L("Studio owner: leave the first box blank and use the studio password.", "工作室负责人：第一栏留空，使用工作室密码。")}</p></form>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Connect Claude · Sourcebook</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bodoni+Moda:ital,opsz@1,6..96&family=Hanken+Grotesk:wght@400;500&family=IBM+Plex+Mono&family=Noto+Serif+SC&family=Noto+Sans+SC&display=swap" media="print" onload="this.media='all'">
<style>:root{--g:#EEEDEA;--p:#F7F6F4;--i:#1A1918;--m:#8A8580;--r:#D6D3CE;--c:#A3322B}@media(prefers-color-scheme:dark){:root{--g:#141413;--p:#1C1B1A;--i:#ECEAE6;--m:#86817B;--r:#34322F;--c:#E07A72}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--g);color:var(--i);font:15px/1.5 "Hanken Grotesk","Noto Sans SC",system-ui,sans-serif;padding:24px}
main{width:min(400px,100%)}.e{font:11px "IBM Plex Mono",monospace;letter-spacing:.14em;text-transform:uppercase;color:var(--m)}
h1{font:italic 400 44px/1.05 "Bodoni Moda","Noto Serif SC",Georgia,serif;margin:8px 0 14px}label{display:block;font-size:12px;color:var(--m)}
.lead{color:var(--m);font-size:14px;margin:0 0 20px}.lead b{color:var(--i);font-weight:500}
input{width:100%;font:inherit;font-size:17px;color:var(--i);background:transparent;border:0;border-bottom:1px solid var(--r);padding:10px 2px;margin-top:4px}input:focus{outline:none;border-color:var(--i)}
.note{font-size:12px;color:var(--m);margin-top:18px}button{margin-top:22px;width:100%;padding:12px;font:inherit;background:var(--i);color:var(--g);border:1px solid var(--i);cursor:pointer}
button.alt{margin-top:10px;background:transparent;color:var(--m);border-color:var(--r)}.err{color:var(--c);font-size:13px;margin:0 0 16px}
.top{display:flex;justify-content:space-between;align-items:center}.lt{display:flex;border:1px solid var(--r)}.lt button{margin:0;width:auto;padding:3px 9px;font:11px "IBM Plex Mono",monospace;background:transparent;color:var(--m);border:0}.lt button[aria-pressed=true]{background:var(--i);color:var(--g)}
html[lang=en] [data-zh],html[lang=zh-CN] [data-en]{display:none}</style>
<script>try{if(localStorage.getItem("sb_lang")==="zh")document.documentElement.lang="zh-CN"}catch(_){}</script></head>
<body><main><div class="top"><div class="e">${L("Sourcebook · Claude", "选材手册 · Claude")}</div><div class="lt"><button type="button" data-l="en">EN</button><button type="button" data-l="zh">中文</button></div></div>
<h1>${L("Connect Claude", "连接 Claude")}</h1>
<p class="lead">${L("Claude will be able to read your projects and the Sourcing library, add library images to projects, attach drawings to pieces and change pieces, as you. It can't delete anything, manage people or send emails.", "Claude 将以您的身份读取项目和选材库、把选材库图片加入项目、为物品附加图纸并修改物品。它不能删除任何内容、管理人员或发送邮件。")}</p>
${E ? `<p class="err">${L(E[0], E[1])}</p>` : ""}${form}</main>
<script>const sync=()=>document.querySelectorAll("[data-l]").forEach(b=>b.setAttribute("aria-pressed",String((document.documentElement.lang==="zh-CN")===(b.dataset.l==="zh"))));sync();
document.querySelectorAll("[data-l]").forEach(b=>b.onclick=()=>{const zh=b.dataset.l==="zh";document.documentElement.lang=zh?"zh-CN":"en";try{localStorage.setItem("sb_lang",zh?"zh":"en")}catch(_){}sync()});</script></body></html>`;
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Content-Security-Policy": "frame-ancestors 'none'", "Referrer-Policy": "no-referrer" });
  res.end(html);
}
