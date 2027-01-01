// Notezz — Cloudflare Pages password-only middleware.
// Every request (pages, images, JSON, sitemap, ...) needs a valid HMAC-signed
// session cookie created with NOTEZZ_PASSWORD. Fails closed if misconfigured.
//
// Env var (Cloudflare Pages secret: `npx wrangler pages secret put NOTEZZ_PASSWORD --project-name notezz`;
// local dev: .dev.vars):
//   NOTEZZ_PASSWORD

const COOKIE_NAME = "notezz_session";
const SESSION_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const enc = new TextEncoder();

// ---------- helpers ----------

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

// Only same-site absolute paths are allowed as redirect targets (no open redirect).
function safePath(value) {
  return typeof value === "string" &&
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("\\") &&
    !/[\r\n]/.test(value)
    ? value
    : "/";
}

function getCookie(request, name) {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const trimmed = part.trim();
    const sep = trimmed.indexOf("=");
    if (sep < 0) continue;
    if (trimmed.slice(0, sep) === name) {
      const raw = trimmed.slice(sep + 1);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return "";
}

function toBase64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  try {
    const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
    const bin = atob(b64 + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function importKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

// Constant-time password check using HMAC-SHA256.
async function checkPassword(input, expected) {
  if (typeof input !== "string" || !input) return false;
  const key = await importKey("notezz-pw-check");
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(expected));
  return crypto.subtle.verify("HMAC", key, sig, enc.encode(input));
}

async function createSessionToken(secret) {
  const exp = Date.now() + SESSION_TTL_SEC * 1000;
  const payload = String(exp);
  const key = await importKey(`notezz-session:${secret}`);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(payload)));
  return `${payload}.${toBase64Url(sig)}`;
}

async function verifySessionToken(token, secret) {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sigBytes = fromBase64Url(token.slice(dot + 1));
  if (!sigBytes) return false;
  const exp = Number(payload);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  const key = await importKey(`notezz-session:${secret}`);
  return crypto.subtle.verify("HMAC", key, sigBytes, enc.encode(payload));
}

function sessionCookieHeader(token, secure, maxAge = SESSION_TTL_SEC) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    `Max-Age=${Math.floor(maxAge)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function redirect(path, setCookie = null) {
  const headers = new Headers({ Location: path, "Cache-Control": "no-store" });
  if (setCookie) headers.append("Set-Cookie", setCookie);
  return new Response(null, { status: 303, headers });
}

function forbidden() {
  return new Response("Forbidden", {
    status: 403,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

// Auth page: tight CSP (inline CSS only, forms may only post to this site).
function page(title, content) {
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>${escapeHtml(title)} — Notezz</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
      background: #101114; color: #f4f4f5; font: 16px system-ui, sans-serif; }
    main { width: 100%; max-width: 390px; padding: 30px; border: 1px solid #34363d;
      border-radius: 16px; background: #191a20; }
    h1 { font-size: 26px; margin: 0 0 8px; }
    p { color: #b8bbc5; line-height: 1.5; }
    label { display: block; margin: 18px 0 7px; }
    input { width: 100%; padding: 12px; border-radius: 8px; border: 1px solid #454751;
      background: #101114; color: white; font: inherit; }
    button { width: 100%; margin-top: 22px; padding: 12px; border: 0; border-radius: 8px;
      background: #8b9cff; color: #101114; font: inherit; font-weight: 650; cursor: pointer; }
    .error { color: #ff9b9b; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    ${content}
  </main>
</body>
</html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; " +
        "frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function logoutButton() {
  return `
    <style>
      /* --- Hide Quartz Graph View --- */
      .graph, .global-graph-outer { display: none !important; }

      /* --- Hide Quartz Graph View --- */
      .graph, .global-graph-outer { display: none !important; }

      /* --- Dark-mode wipe (View Transitions API) --- */
      ::view-transition-old(root), ::view-transition-new(root) { animation: none; mix-blend-mode: normal; }
      ::view-transition-new(root) { z-index: 2147483645; }

      /* --- Better folder-page layout: compact cards + horizontal tag pills --- */
      .page-listing .section-ul { list-style: none !important; padding: 0 !important; margin: 14px 0 0 !important; display: flex; flex-direction: column; gap: 10px; }
      .page-listing .section-li { margin: 0 !important; list-style: none !important; }
      .page-listing .section-li > .section {
        display: grid !important;
        grid-template-columns: 1fr auto !important;
        grid-template-areas: "desc meta" "tags tags" !important;
        align-items: baseline !important;
        gap: 6px 14px !important;
        padding: 13px 16px !important;
        border-radius: 13px !important;
        background: rgba(255,255,255,0.032) !important;
        border: 1px solid rgba(255,255,255,0.085) !important;
        box-shadow: inset 0 1px 0 rgba(255,255,255,0.04);
        transition: border-color .2s ease, background .2s ease, transform .2s cubic-bezier(.22,1,.36,1);
      }
      .page-listing .section-li > .section:hover {
        background: rgba(255,255,255,0.055) !important;
        border-color: rgba(139,156,255,0.38) !important;
        transform: translateY(-1px);
      }
      .page-listing .section-li > .section > .desc { grid-area: desc !important; margin: 0 !important; }
      .page-listing .section-li > .section > .desc h3 { margin: 0 !important; font-size: 1.05rem !important; }
      .page-listing .section-li > .section > .meta { grid-area: meta !important; margin: 0 !important; font-size: 0.78rem !important; opacity: 0.65; white-space: nowrap; }
      .page-listing .section-li > .section > .tags {
        grid-area: tags !important;
        display: flex !important;
        flex-wrap: wrap !important;
        gap: 5px !important;
        list-style: none !important;
        padding: 0 !important;
        margin: 2px 0 0 !important;
        justify-content: flex-start !important;
        text-align: left !important;
      }
      .page-listing .section-li > .section > .tags > li {
        display: inline-flex !important;
        margin: 0 !important;
        padding: 0 !important;
        list-style: none !important;
      }
      .page-listing .section-li > .section > .tags > li::before,
      .page-listing .section-li > .section > .tags > li::marker { content: none !important; display: none !important; }
      .page-listing .section-li > .section > .tags a.tag-link {
        font-size: 0.72rem !important;
        padding: 2px 8px !important;
        border-radius: 999px !important;
        line-height: 1.45 !important;
        white-space: nowrap;
      }

      /* --- Align Notezz, breadcrumbs, and Ask AI on one top row (no separate bar bg) --- */
      .page > #quartz-body .sidebar.left { padding-top: 1.0rem !important; }
      .page > #quartz-body .sidebar.right { padding-top: 4.5rem !important; }
      .page > #quartz-body .center { padding-top: 1.1rem !important; }
      .page > #quartz-body .center .page-header,
      .page > #quartz-body .page-header { margin-top: 0 !important; padding-top: 0 !important; }
      .page > #quartz-body .breadcrumb-container { min-height: 36px; display: flex; align-items: center; flex-wrap: wrap; margin: 0 !important; }
      .page > #quartz-body .sidebar.left .page-title { margin: 0 !important; min-height: 36px; display: flex; align-items: center; }
      @media (min-width: 1100px) {
        .page > #quartz-body { max-width: 1460px; margin: 0 auto; }
        article.popover-hint { max-width: 100%; }
      }
      @media (max-width: 800px) {
        .page > #quartz-body .sidebar.left { padding-top: 4.2rem !important; }
        .page > #quartz-body .sidebar.right { padding-top: 1.5rem !important; }
        .page > #quartz-body .center { padding-top: 0.5rem !important; }
      }
      /* Light mode card polish */
      :root[saved-theme="light"] .page-listing .section-li > .section {
        background: rgba(0,0,0,0.025) !important;
        border-color: rgba(0,0,0,0.09) !important;
      }
      :root[saved-theme="light"] .page-listing .section-li > .section:hover {
        background: rgba(0,0,0,0.04) !important;
        border-color: rgba(40,75,99,0.35) !important;
      }

      /* --- Topbar (Liquid Glass pills; Log out tucked inside account menu) --- */
      #notezz-topbar { position:fixed; right:20px; top:14px; z-index:2147483645; display:flex; gap:8px; align-items:center;
        transition:opacity .22s ease, transform .24s cubic-bezier(.22,1,.36,1); }
      #notezz-topbar.nz-hidden { opacity:0; transform:translateY(-8px); pointer-events:none; }
      #notezz-topbar > button, #notezz-menu-wrap > button {
        width:auto; margin:0; height:36px; padding:0 14px; border-radius:11px; font:600 13px system-ui,sans-serif;
        cursor:pointer; line-height:1; display:inline-flex; align-items:center; gap:7px;
        backdrop-filter:blur(14px); -webkit-backdrop-filter:blur(14px);
        transition:transform .18s cubic-bezier(.34,1.56,.64,1), background .2s ease, border-color .2s ease, box-shadow .2s ease; }
      #notezz-topbar > button:hover, #notezz-menu-wrap > button:hover { transform:translateY(-1px); }
      #notezz-topbar > button:active, #notezz-menu-wrap > button:active { transform:scale(0.95); }
      #notezz-rag-toggle { border:1px solid rgba(139,156,255,0.48);
        background:linear-gradient(135deg,rgba(99,115,215,0.36),rgba(35,40,66,0.78));
        color:#eef1ff; box-shadow:0 4px 18px rgba(0,0,0,0.35), inset 0 1px 0 rgba(255,255,255,0.22); }
      #notezz-rag-toggle:hover { border-color:rgba(139,156,255,0.8); box-shadow:0 6px 22px rgba(99,115,215,0.35), inset 0 1px 0 rgba(255,255,255,0.3); }
      #notezz-menu-wrap { position:relative; }
      #notezz-menu-btn { padding:0 10px !important; border:1px solid rgba(255,255,255,0.14);
        background:rgba(25,26,32,0.74); color:#d4d4d8;
        box-shadow:0 4px 16px rgba(0,0,0,0.32), inset 0 1px 0 rgba(255,255,255,0.12); }
      #notezz-menu-btn:hover { background:rgba(40,42,52,0.86); color:#fff; border-color:rgba(255,255,255,0.24); }
      /* --- Origin-aware account menu --- */
      #notezz-menu-pop { display:block; position:absolute; right:0; top:46px; min-width:190px; padding:7px;
        border-radius:12px; background:rgba(20,21,28,0.94); backdrop-filter:blur(18px); -webkit-backdrop-filter:blur(18px);
        border:1px solid rgba(255,255,255,0.12); box-shadow:0 12px 32px rgba(0,0,0,0.55);
        font:13px system-ui,sans-serif; color:#e4e4e7;
        transform-origin:top right; opacity:0; transform:scale(0.88) translateY(-6px); pointer-events:none;
        transition:opacity .2s ease, transform .24s cubic-bezier(.22,1,.36,1); }
      #notezz-menu-pop.nz-open { opacity:1; transform:scale(1) translateY(0); pointer-events:auto; }
      .nz-menu-meta { padding:6px 10px 8px; font-size:11px; color:#9ca3af; border-bottom:1px solid rgba(255,255,255,0.08); margin-bottom:6px; }
      /* --- Hold-to-confirm Log out (drains back on early release) --- */
      .nz-menu-logout { position:relative; overflow:hidden; width:100%; margin:0; padding:9px 10px; border-radius:8px;
        border:1px solid rgba(239,68,68,0.22); background:rgba(239,68,68,0.06);
        color:#fca5a5; font:600 12.5px system-ui,sans-serif; text-align:left; cursor:pointer; display:flex; align-items:center; gap:8px;
        user-select:none; -webkit-user-select:none; touch-action:none; }
      .nz-menu-logout .nz-hold-fill { position:absolute; inset:0; width:0%; background:rgba(239,68,68,0.38); pointer-events:none; transition:width .18s ease-out; }
      .nz-menu-logout.nz-holding .nz-hold-fill { width:100%; transition:width .85s linear; }
      .nz-menu-logout > svg, .nz-menu-logout > span { position:relative; z-index:1; }

      /* --- Skeleton handoff inside Ask AI drawer --- */
      @keyframes nz-shimmer { 0%{background-position:200% 0;} 100%{background-position:-200% 0;} }
      .nz-skel { display:flex; flex-direction:column; gap:7px; margin-top:6px; }
      .nz-skel-bar { height:10px; border-radius:5px;
        background:linear-gradient(90deg,rgba(255,255,255,0.05) 25%,rgba(255,255,255,0.14) 50%,rgba(255,255,255,0.05) 75%);
        background-size:200% 100%; animation:nz-shimmer 1.25s ease-in-out infinite; }
      .nz-skel-bar.w92 { width:92%; } .nz-skel-bar.w76 { width:76%; } .nz-skel-bar.w52 { width:52%; }

      /* --- Mobile tap targets --- */
      @media (pointer: coarse), (max-width: 640px) {
        #notezz-topbar > button, #notezz-menu-wrap > button { height:44px; min-width:44px; }
        #notezz-rag-close { width:44px; height:44px; }
        #notezz-rag-submit, #notezz-rag-input { min-height:44px; }
        .explorer li a, .explorer .folder-container { min-height:38px; display:flex; align-items:center; }
      }

      /* --- Backdrop scrim (click outside to close drawer) --- */
      #notezz-rag-backdrop { position:fixed; inset:0; z-index:2147483645; background:rgba(0,0,0,0.38);
        backdrop-filter:blur(2px); -webkit-backdrop-filter:blur(2px);
        opacity:0; pointer-events:none; transition:opacity .26s ease; }
      #notezz-rag-backdrop.nz-open { opacity:1; pointer-events:auto; }

      /* --- Ask AI drawer (Liquid Glass + spring slide + easy top-right close) --- */
      #notezz-rag-panel { display:flex; position:fixed; top:0; right:0; bottom:0; width:min(450px,96vw); z-index:2147483647;
        background:rgba(18,19,25,0.88); backdrop-filter:blur(24px) saturate(145%); -webkit-backdrop-filter:blur(24px) saturate(145%);
        color:#f4f4f5; border-left:1px solid rgba(255,255,255,0.12);
        box-shadow:-18px 0 54px rgba(0,0,0,0.6), inset 1px 0 0 rgba(255,255,255,0.06);
        font:14px/1.55 system-ui,-apple-system,sans-serif; flex-direction:column; padding:16px; box-sizing:border-box;
        transform:translateX(104%); opacity:0; pointer-events:none;
        transition:transform .34s cubic-bezier(.22,1,.36,1), opacity .24s ease; }
      #notezz-rag-panel.nz-open { transform:translateX(0); opacity:1; pointer-events:auto; }
      #notezz-rag-panel * { box-sizing:border-box; }
      #notezz-rag-head { display:flex; justify-content:space-between; align-items:center; gap:10px;
        padding-bottom:12px; margin-bottom:12px; border-bottom:1px solid rgba(255,255,255,0.08); }
      #notezz-rag-title { font-size:17px; font-weight:700; letter-spacing:-0.015em; color:#fff; min-height:24px; }
      #notezz-rag-clear { width:auto; height:32px; margin:0; padding:0 10px; border-radius:8px;
        background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.12);
        color:#a1a1aa; font:500 11.5px system-ui,sans-serif; cursor:pointer;
        transition:background .16s ease, color .16s ease; }
      #notezz-rag-clear:hover { background:rgba(255,255,255,0.12); color:#f4f4f5; }
      #notezz-rag-close { width:36px; height:36px; margin:0; padding:0; display:inline-flex; align-items:center; justify-content:center;
        background:rgba(255,255,255,0.07); border:1px solid rgba(255,255,255,0.16);
        color:#f4f4f5; border-radius:10px; font:500 20px/1 system-ui,sans-serif; cursor:pointer;
        transition:background .18s ease, border-color .18s ease, transform .18s cubic-bezier(.34,1.56,.64,1); }
      #notezz-rag-close:hover { background:rgba(255,255,255,0.16); border-color:rgba(255,255,255,0.3); transform:rotate(90deg); }
      #notezz-rag-close:active { transform:rotate(90deg) scale(0.92); }
      #notezz-rag-messages { flex:1; overflow-y:auto; display:flex; flex-direction:column; gap:12px; padding-right:4px; }
      @keyframes nz-msg-in { from{opacity:0; transform:translateY(8px) scale(0.98);} to{opacity:1; transform:translateY(0) scale(1);} }
      .nz-msg-user { background:linear-gradient(135deg,rgba(79,97,196,0.45),rgba(39,45,77,0.85));
        border:1px solid rgba(139,156,255,0.32); padding:9px 13px; border-radius:14px 14px 4px 14px;
        align-self:flex-end; max-width:90%; word-wrap:break-word; white-space:pre-wrap; animation:nz-msg-in .26s cubic-bezier(.22,1,.36,1); }
      .nz-msg-ai { background:rgba(28,30,38,0.78); border:1px solid rgba(255,255,255,0.09);
        padding:12px 14px; border-radius:14px 14px 14px 4px; word-wrap:break-word;
        box-shadow:inset 0 1px 0 rgba(255,255,255,0.06); animation:nz-msg-in .28s cubic-bezier(.22,1,.36,1); }
      .nz-ai-head { display:flex; justify-content:flex-end; margin-bottom:4px; }
      .nz-copy-btn { width:auto; margin:0; display:inline-flex; align-items:center; gap:4px; padding:3px 8px;
        border-radius:7px; border:1px solid rgba(255,255,255,0.1); background:rgba(255,255,255,0.04);
        color:#a1a1aa; font:500 11px system-ui,sans-serif; cursor:pointer; transition:all .18s ease; }
      .nz-copy-btn:hover { background:rgba(255,255,255,0.1); color:#f4f4f5; }
      .nz-copy-btn.nz-copied { border-color:rgba(134,239,172,0.5); color:#86efac; background:rgba(134,239,172,0.1); }
      .nz-check { width:13px; height:13px; }
      .nz-check path { stroke-dasharray:20; stroke-dashoffset:20; animation:nz-draw .32s ease forwards; }
      @keyframes nz-draw { to{ stroke-dashoffset:0; } }

      /* --- Rendered Markdown --- */
      .nz-md h1,.nz-md h2,.nz-md h3,.nz-md h4 { margin:12px 0 6px; font-weight:650; color:#fff; line-height:1.3; }
      .nz-md h1 { font-size:17px; } .nz-md h2 { font-size:15.5px; } .nz-md h3 { font-size:14.5px; color:#dce2ff; } .nz-md h4 { font-size:13.5px; }
      .nz-md > :first-child { margin-top:0; } .nz-md > :last-child { margin-bottom:0; }
      .nz-md p { margin:0 0 8px; }
      .nz-md ul,.nz-md ol { margin:4px 0 10px; padding-left:20px; }
      .nz-md li { margin:3px 0; }
      .nz-md strong { color:#fff; font-weight:650; }
      .nz-md code { font:12.5px ui-monospace,SFMono-Regular,Consolas,monospace; background:rgba(255,255,255,0.08); padding:1px 5px; border-radius:5px; color:#c7d2fe; }
      .nz-md pre { background:#0d0e12; border:1px solid rgba(255,255,255,0.08); border-radius:8px; padding:10px; overflow-x:auto; margin:6px 0 10px; }
      .nz-md pre code { background:none; padding:0; }
      .nz-md a { color:#a8b5ff; text-decoration:underline; text-underline-offset:2px; }
      .nz-cite-n { display:inline-block; font:600 10.5px/1 system-ui,sans-serif; padding:2px 5px; border-radius:5px; margin:0 1px;
        background:rgba(139,156,255,0.18); color:#c7d2fe; border:1px solid rgba(139,156,255,0.35); vertical-align:middle; }
      .nz-cite-w { display:inline-block; font:600 10.5px/1 system-ui,sans-serif; padding:2px 5px; border-radius:5px; margin:0 1px;
        background:rgba(134,239,172,0.15); color:#86efac; border:1px solid rgba(134,239,172,0.35); vertical-align:middle; }
      .nz-src-group { border-top:1px solid rgba(255,255,255,0.08); margin-top:10px; padding-top:7px; }
      .nz-src-label { display:flex; align-items:center; gap:6px; font-size:10.5px; text-transform:uppercase; letter-spacing:0.06em; color:#9ca3af; margin-bottom:4px; }
      .nz-odo { display:inline-block; font-variant-numeric:tabular-nums; font-weight:700; color:#e4e4e7;
        background:rgba(255,255,255,0.08); border-radius:999px; padding:1px 6px; font-size:10px; line-height:1.4; }
      .nz-src-link { display:block; color:#a8b5ff; text-decoration:none; margin-top:4px; font-size:12px; line-height:1.35; transition:transform .16s ease, color .16s ease; }
      .nz-src-link:hover { text-decoration:underline; transform:translateX(2px); }
      .nz-src-web { color:#86efac; }

      /* --- Liquid Glass + Toggle Squash switch --- */
      #notezz-web-row { display:flex; align-items:center; justify-content:space-between; margin-top:10px; padding:6px 10px;
        border-radius:12px; background:rgba(255,255,255,0.045); border:1px solid rgba(255,255,255,0.1);
        box-shadow:inset 0 1px 0 rgba(255,255,255,0.06); }
      .nz-web-label { display:flex; align-items:center; gap:7px; font-size:12.5px; color:#d4d4d8; cursor:pointer; user-select:none; }
      .nz-web-badge { font-size:10px; padding:1px 6px; border-radius:999px; background:rgba(255,255,255,0.07); color:#9ca3af; transition:all .22s ease; }
      .nz-switch { position:relative; width:46px; height:26px; padding:0; margin:0; border-radius:999px; cursor:pointer;
        border:1px solid rgba(255,255,255,0.16);
        background:linear-gradient(180deg,rgba(255,255,255,0.08),rgba(255,255,255,0.02));
        box-shadow:inset 0 2px 6px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.12);
        transition:background .28s ease, border-color .28s ease, box-shadow .28s ease; }
      .nz-switch[aria-checked="true"] {
        border-color:rgba(139,156,255,0.65);
        background:linear-gradient(135deg,#667eea,#8b9cff);
        box-shadow:inset 0 1px 1px rgba(255,255,255,0.35), 0 0 14px rgba(139,156,255,0.45); }
      .nz-knob { position:absolute; top:2px; left:2px; width:20px; height:20px; border-radius:999px; pointer-events:none;
        background:linear-gradient(180deg,#ffffff,#dfe3ee);
        box-shadow:0 2px 6px rgba(0,0,0,0.4), inset 0 1px 1px rgba(255,255,255,0.9);
        transform:translateX(0); transition:transform .34s cubic-bezier(.34,1.56,.64,1); }
      .nz-switch[aria-checked="true"] .nz-knob { transform:translateX(20px); }
      @keyframes nz-squash-on { 0%{width:20px;left:2px;} 40%{width:29px;left:2px;} 100%{width:20px;left:2px;} }
      @keyframes nz-squash-off { 0%{width:20px;left:2px;} 40%{width:29px;left:-7px;} 100%{width:20px;left:2px;} }
      .nz-switch.nz-anim-on .nz-knob { animation:nz-squash-on .34s cubic-bezier(.22,1,.36,1); }
      .nz-switch.nz-anim-off .nz-knob { animation:nz-squash-off .34s cubic-bezier(.22,1,.36,1); }

      /* --- Form --- */
      #notezz-rag-form { display:flex; gap:8px; margin-top:8px; align-items:flex-end; }
      #notezz-rag-input { flex:1; width:auto; margin:0; padding:10px 12px; border-radius:10px;
        border:1px solid rgba(255,255,255,0.14); background:rgba(13,14,18,0.85); color:#fff; font:inherit; outline:none;
        resize:none; min-height:42px; max-height:140px; line-height:1.4; overflow-y:auto;
        transition:border-color .18s ease, box-shadow .18s ease; }
      #notezz-rag-input:focus { border-color:#8b9cff; box-shadow:0 0 0 2px rgba(139,156,255,0.22); }
      #notezz-rag-submit { width:auto; margin:0; height:42px; padding:0 16px; border:0; border-radius:10px;
        background:linear-gradient(135deg,#7c8fff,#9aa9ff); color:#101114; font:650 14px system-ui,sans-serif; cursor:pointer;
        transition:transform .16s cubic-bezier(.34,1.56,.64,1), filter .16s ease; }
      #notezz-rag-submit:hover { filter:brightness(1.06); }
      #notezz-rag-submit:active { transform:scale(0.95); }

      /* --- Toast stack --- */
      #notezz-toasts { position:fixed; left:20px; bottom:20px; z-index:2147483647; display:flex; flex-direction:column-reverse; gap:8px; pointer-events:none; }
      .nz-toast { padding:9px 14px; border-radius:11px; font:500 12.5px system-ui,sans-serif; color:#f4f4f5;
        background:rgba(20,22,30,0.88); backdrop-filter:blur(14px); -webkit-backdrop-filter:blur(14px);
        border:1px solid rgba(255,255,255,0.14); box-shadow:0 8px 24px rgba(0,0,0,0.45);
        animation:nz-toast-in .24s cubic-bezier(.22,1,.36,1); transition:opacity .22s ease, transform .22s ease; }
      .nz-toast.nz-out { opacity:0; transform:translateY(8px) scale(0.96); }
      @keyframes nz-toast-in { from{opacity:0; transform:translateY(12px) scale(0.94);} to{opacity:1; transform:translateY(0) scale(1);} }
    </style>
    <div id="notezz-topbar">
      <button id="notezz-rag-toggle" type="button">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/></svg>
        <span>Ask AI</span>
      </button>
      <div id="notezz-menu-wrap">
        <button id="notezz-menu-btn" type="button" aria-label="Account menu" aria-expanded="false" title="Account">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg>
        </button>
        <div id="notezz-menu-pop" role="menu">
          <div class="nz-menu-meta">Notezz · Private session</div>
          <form id="notezz-logout-form" method="POST" action="/auth/logout" style="margin:0">
            <button id="notezz-logout-hold" class="nz-menu-logout" type="button" role="menuitem">
              <span class="nz-hold-fill"></span>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
              <span>Hold to log out</span>
            </button>
          </form>
        </div>
      </div>
    </div>
    <div id="notezz-rag-backdrop"></div>
    <div id="notezz-rag-panel" aria-hidden="true">
      <div id="notezz-rag-head">
        <strong id="notezz-rag-title">Ask your notes</strong>
        <div style="display:flex;align-items:center;gap:6px">
          <button id="notezz-rag-clear" type="button" title="Start a fresh chat">Clear</button>
          <button id="notezz-rag-close" type="button" aria-label="Close Ask AI (Esc)" title="Close (Esc)">&times;</button>
        </div>
      </div>
      <div id="notezz-rag-messages">
        <div style="color:#a1a1aa;line-height:1.5">Ask anything across your saved Instagram notes. Answers are grounded with Gemini embeddings and link back to the source notes. Press <kbd style="padding:1px 5px;border-radius:4px;background:rgba(255,255,255,0.08);font-size:11px">Esc</kbd> or click outside to close.</div>
      </div>
      <div id="notezz-web-row">
        <span class="nz-web-label" id="notezz-web-label">
          <span>Web search</span>
          <span class="nz-web-badge" id="notezz-web-badge">Notes only</span>
        </span>
        <button id="notezz-rag-web" type="button" role="switch" aria-checked="false" aria-label="Include web search" class="nz-switch">
          <span class="nz-knob"></span>
        </button>
      </div>
      <form id="notezz-rag-form">
        <textarea id="notezz-rag-input" rows="1" placeholder="Ask… (Shift+Enter for new line)"></textarea>
        <button id="notezz-rag-submit" type="submit">Ask</button>
      </form>
    </div>
    <div id="notezz-toasts" aria-live="polite"></div>
    <script>
      window.__nzInitRag = () => {
        const topbar = document.getElementById("notezz-topbar");
        const backdrop = document.getElementById("notezz-rag-backdrop");
        const panel = document.getElementById("notezz-rag-panel");
        const titleEl = document.getElementById("notezz-rag-title");
        const toggle = document.getElementById("notezz-rag-toggle");
        const clearBtn = document.getElementById("notezz-rag-clear");
        const closeBtn = document.getElementById("notezz-rag-close");
        const menuBtn = document.getElementById("notezz-menu-btn");
        const menuPop = document.getElementById("notezz-menu-pop");
        const form = document.getElementById("notezz-rag-form");
        const input = document.getElementById("notezz-rag-input");
        const webBtn = document.getElementById("notezz-rag-web");
        const webLabel = document.getElementById("notezz-web-label");
        const webBadge = document.getElementById("notezz-web-badge");
        const msgs = document.getElementById("notezz-rag-messages");
        const toasts = document.getElementById("notezz-toasts");
        if (!panel || !toggle || !form || !webBtn || panel.dataset.nzBound === "1") return;
        panel.dataset.nzBound = "1";

        const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

        // Toast stack helper
        const toast = (msg) => {
          if (!toasts) return;
          const el = document.createElement("div");
          el.className = "nz-toast";
          el.textContent = msg;
          toasts.appendChild(el);
          setTimeout(() => { el.classList.add("nz-out"); setTimeout(() => el.remove(), 240); }, 2000);
        };

        // Account menu (origin-aware popover + hold-to-confirm Log out)
        const closeMenu = () => { if (menuPop) menuPop.classList.remove("nz-open"); if (menuBtn) menuBtn.setAttribute("aria-expanded", "false"); };
        if (menuBtn && menuPop) {
          menuBtn.onclick = (e) => {
            e.stopPropagation();
            const open = !menuPop.classList.contains("nz-open");
            menuPop.classList.toggle("nz-open", open);
            menuBtn.setAttribute("aria-expanded", String(open));
          };
          document.addEventListener("click", (e) => {
            if (!e.target.closest || !e.target.closest("#notezz-menu-wrap")) closeMenu();
          });
        }
        const holdBtn = document.getElementById("notezz-logout-hold");
        const logoutForm = document.getElementById("notezz-logout-form");
        if (holdBtn && logoutForm) {
          let holdTimer = null;
          const startHold = (e) => {
            if (e.button && e.button !== 0) return;
            holdBtn.classList.add("nz-holding");
            clearTimeout(holdTimer);
            holdTimer = setTimeout(() => { logoutForm.submit(); }, 850);
          };
          const cancelHold = () => {
            holdBtn.classList.remove("nz-holding");
            clearTimeout(holdTimer);
          };
          holdBtn.addEventListener("pointerdown", startHold);
          holdBtn.addEventListener("pointerup", cancelHold);
          holdBtn.addEventListener("pointerleave", cancelHold);
          holdBtn.addEventListener("pointercancel", cancelHold);
        }

        // Noticeable, smooth text decode micro-interaction (guarded per element)
        const GLYPHS = "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789#$%&*";
        const decodeTimers = new WeakMap();
        const decodeText = (el, targetText, opts = {}) => {
          if (!el) return;
          const target = targetText !== undefined ? targetText : (el.dataset.nzOrig || el.textContent || "");
          if (!target || !target.trim()) return;
          el.dataset.nzOrig = target;
          const prev = decodeTimers.get(el);
          if (prev) clearInterval(prev);
          const duration = opts.duration || Math.min(900, Math.max(480, target.length * 26));
          const tickMs = 28;
          const steps = Math.max(12, Math.round(duration / tickMs));
          const stepInc = target.length / steps;
          let revealed = 0;
          const timer = setInterval(() => {
            revealed += stepInc;
            let out = "";
            for (let i = 0; i < target.length; i++) {
              const ch = target[i];
              if (ch === " " || ch === "\\n" || i < revealed) out += ch;
              else if (i < revealed + 6) out += GLYPHS[(Math.random() * GLYPHS.length) | 0];
              else out += GLYPHS[(Math.random() * GLYPHS.length) | 0];
            }
            el.textContent = out;
            if (revealed >= target.length) {
              clearInterval(timer);
              decodeTimers.delete(el);
              el.textContent = target;
            }
          }, tickMs);
          decodeTimers.set(el, timer);
        };

        // Decode visible headings on load and on every Quartz SPA navigation
        let h2Observer = null;
        const bindPageDecodes = () => {
          const siteTitle = document.querySelector(".page-title a");
          if (siteTitle && !siteTitle.dataset.nzDone) {
            siteTitle.dataset.nzDone = "1";
            decodeText(siteTitle, siteTitle.textContent.trim(), { duration: 600 });
          }
          const h1 = document.querySelector("h1.article-title, article h1, .center h1");
          if (h1 && h1.dataset.nzDecodedFor !== location.pathname) {
            h1.dataset.nzDecodedFor = location.pathname;
            decodeText(h1, h1.textContent.trim(), { duration: 720 });
          }
          if (h2Observer) h2Observer.disconnect();
          if ("IntersectionObserver" in window) {
            h2Observer = new IntersectionObserver((entries) => {
              for (const ent of entries) {
                if (ent.isIntersecting) {
                  const el = ent.target;
                  h2Observer.unobserve(el);
                  if (!el.dataset.nzSeen) {
                    el.dataset.nzSeen = "1";
                    decodeText(el, el.textContent.trim(), { duration: 520 });
                  }
                }
              }
            }, { threshold: 0.25 });
            document.querySelectorAll("article h2, .page-listing .desc h3 a").forEach((el) => {
              if (!el.dataset.nzSeen && el.childElementCount === 0) h2Observer.observe(el);
            });
          }
        };
        bindPageDecodes();
        document.addEventListener("nav", () => setTimeout(bindPageDecodes, 40));

        // Subtle text decode on Explorer link / folder hover
        if (!window.__nzHoverBound) {
          window.__nzHoverBound = true;
          document.addEventListener("mouseenter", (e) => {
            const el = e.target && e.target.closest && e.target.closest(".explorer .folder-title, .explorer li a");
            if (!el || el.childElementCount > 0) return;
            const orig = el.dataset.nzOrig || el.textContent.trim();
            if (!orig || orig.length > 42) return;
            decodeText(el, orig, { duration: 360 });
          }, true);
        }

        // Click folder NAME again to collapse it (not just the > chevron)
        if (!window.__nzFolderToggleBound) {
          window.__nzFolderToggleBound = true;
          document.addEventListener("click", (e) => {
            const target = e.target;
            if (!target || !target.closest) return;
            if (target.closest(".folder-icon")) return; // let chevron behave natively
            const titleHit = target.closest(".explorer .folder-container .folder-title, .explorer .folder-container .folder-button");
            if (!titleHit) return;
            const container = titleHit.closest(".folder-container");
            const outer = container && container.nextElementSibling;
            const icon = container && container.querySelector(".folder-icon");
            if (!outer || !outer.classList.contains("folder-outer") || !icon) return;
            if (outer.classList.contains("open")) {
              e.preventDefault();
              e.stopPropagation();
              icon.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
            }
          }, true);
        }

        // Number odometer roll-up
        const animateOdometer = (el, target) => {
          if (!el) return;
          let cur = 0;
          const step = () => {
            el.textContent = String(cur);
            if (cur < target) { cur += 1; setTimeout(step, 42); }
          };
          step();
        };

        // Dark-mode circular wipe using View Transitions API (graceful fallback)
        if (!window.__nzWipeBound) {
          window.__nzWipeBound = true;
          document.addEventListener("click", (e) => {
            const btn = e.target && e.target.closest && e.target.closest("button.darkmode");
            if (!btn || !document.startViewTransition || e.__nzBypass) return;
            e.preventDefault();
            e.stopPropagation();
            const r = btn.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const maxR = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
            const vt = document.startViewTransition(() => {
              const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
              ev.__nzBypass = true;
              btn.dispatchEvent(ev);
            });
            vt.ready.then(() => {
              document.documentElement.animate(
                { clipPath: [\`circle(0px at \${x}px \${y}px)\`, \`circle(\${maxR}px at \${x}px \${y}px)\`] },
                { duration: 420, easing: "cubic-bezier(.22,1,.36,1)", pseudoElement: "::view-transition-new(root)" }
              );
            }).catch(() => {});
          }, true);
        }

        // Liquid Glass + Toggle Squash switch
        let useWeb = false;
        const flipWeb = () => {
          useWeb = !useWeb;
          webBtn.setAttribute("aria-checked", String(useWeb));
          webBtn.classList.remove("nz-anim-on", "nz-anim-off");
          void webBtn.offsetWidth;
          webBtn.classList.add(useWeb ? "nz-anim-on" : "nz-anim-off");
          webBadge.textContent = useWeb ? "Notes + Web" : "Notes only";
          webBadge.style.color = useWeb ? "#c7d2fe" : "#9ca3af";
          webBadge.style.background = useWeb ? "rgba(139,156,255,0.22)" : "rgba(255,255,255,0.07)";
          toast(useWeb ? "Web search enabled" : "Notes only mode");
        };
        webBtn.onclick = flipWeb;
        if (webLabel) webLabel.onclick = flipWeb;

        function inlineMd(s) {
          let out = esc(s);
          out = out.replace(/\`([^\`]+)\`/g, "<code>$1</code>");
          out = out.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
          out = out.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
          out = out.replace(/(^|[^*])\\*([^\\s*][^*]*?)\\*(?!\\*)/g, "$1<em>$2</em>");
          out = out.replace(/\\[W(\\d+)\\]/g, '<span class="nz-cite-w">W$1</span>');
          out = out.replace(/\\[(\\d+)\\]/g, '<span class="nz-cite-n">$1</span>');
          return out;
        }

        function renderMd(md) {
          const text = String(md || "").replace(/\\r\\n/g, "\\n");
          const codeBlocks = [];
          const withPlaceholders = text.replace(/\`\`\`([\\w-]*)[\\n]([\\s\\S]*?)\`\`\`/g, (_, _lang, code) => {
            codeBlocks.push("<pre><code>" + esc(code.trimEnd()) + "</code></pre>");
            return "\\n@@CODEBLOCK" + (codeBlocks.length - 1) + "@@\\n";
          });
          const lines = withPlaceholders.split("\\n");
          let html = "", listType = null, para = [];
          const flushPara = () => { if (para.length) { html += "<p>" + para.map(inlineMd).join("<br>") + "</p>"; para = []; } };
          const closeList = () => { if (listType) { html += "</" + listType + ">"; listType = null; } };
          for (const raw of lines) {
            const line = raw.trimEnd();
            const trimmed = line.trim();
            if (!trimmed) { flushPara(); closeList(); continue; }
            const cb = trimmed.match(/^@@CODEBLOCK(\\d+)@@$/);
            if (cb) { flushPara(); closeList(); html += codeBlocks[Number(cb[1])]; continue; }
            const hm = trimmed.match(/^(#{1,4})\\s+(.+)$/);
            if (hm) { flushPara(); closeList(); const lvl = hm[1].length; html += "<h" + lvl + ">" + inlineMd(hm[2]) + "</h" + lvl + ">"; continue; }
            const ul = trimmed.match(/^[-*]\\s+(.+)$/);
            if (ul) { flushPara(); if (listType !== "ul") { closeList(); html += "<ul>"; listType = "ul"; } html += "<li>" + inlineMd(ul[1]) + "</li>"; continue; }
            const ol = trimmed.match(/^\\d+\\.\\s+(.+)$/);
            if (ol) { flushPara(); if (listType !== "ol") { closeList(); html += "<ol>"; listType = "ol"; } html += "<li>" + inlineMd(ol[1]) + "</li>"; continue; }
            closeList();
            para.push(trimmed);
          }
          flushPara(); closeList();
          return html;
        }

        const setOpen = (open) => {
          closeMenu();
          panel.classList.toggle("nz-open", open);
          panel.setAttribute("aria-hidden", String(!open));
          if (backdrop) backdrop.classList.toggle("nz-open", open);
          if (topbar) topbar.classList.toggle("nz-hidden", open);
          if (open) { decodeText(titleEl, "Ask your notes", { duration: 640 }); setTimeout(() => input.focus(), 140); }
        };
        toggle.onclick = () => setOpen(true);
        closeBtn.onclick = () => setOpen(false);
        if (backdrop) backdrop.onclick = () => setOpen(false);
        document.addEventListener("keydown", (e) => {
          if (e.key === "Escape") {
            if (panel.classList.contains("nz-open")) setOpen(false);
            else closeMenu();
          }
        });

        // Persist same-session chat history across page navigations (sessionStorage)
        const HIST_KEY = "notezz-rag-history";
        let chatHistory = [];
        try {
          const saved = JSON.parse(sessionStorage.getItem(HIST_KEY) || "[]");
          if (Array.isArray(saved)) chatHistory = saved.slice(-20);
        } catch (_) {}
        const saveHistory = () => {
          try { sessionStorage.setItem(HIST_KEY, JSON.stringify(chatHistory.slice(-20))); } catch (_) {}
        };
        const appendAiBubble = (el, data) => {
          const srcList = data.sources || [];
          const webList = data.webSources || [];
          const srcHtml = srcList.map((s, i) =>
            '<a class="nz-src-link" href="' + esc(s.path) + '"><span class="nz-cite-n">' + (i + 1) + '</span> ' + esc(s.title) + ' <span style="color:#71717a">(' + esc(s.collection) + ')</span></a>'
          ).join("");
          const webHtml = webList.map((w, i) =>
            '<a class="nz-src-link nz-src-web" href="' + esc(w.url) + '" target="_blank" rel="noopener noreferrer"><span class="nz-cite-w">W' + (i + 1) + '</span> ' + esc(w.title) + '</a>'
          ).join("");
          el.style.color = "#f4f4f5";
          el.innerHTML =
            '<div class="nz-ai-head"><button type="button" class="nz-copy-btn">Copy</button></div>' +
            '<div class="nz-md">' + renderMd(data.answer) + '</div>' +
            (srcHtml ? '<div class="nz-src-group"><div class="nz-src-label">Notes <span class="nz-odo nz-odo-n">0</span></div>' + srcHtml + '</div>' : "") +
            (webHtml ? '<div class="nz-src-group"><div class="nz-src-label">Web <span class="nz-odo nz-odo-w">0</span></div>' + webHtml + '</div>' : "");
          const copyBtn = el.querySelector(".nz-copy-btn");
          if (copyBtn) {
            copyBtn.onclick = async () => {
              try {
                await navigator.clipboard.writeText(data.answer);
                copyBtn.classList.add("nz-copied");
                copyBtn.innerHTML = '<svg class="nz-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3.2L13 4.8"/></svg><span>Copied</span>';
                toast("Answer copied");
                setTimeout(() => { copyBtn.classList.remove("nz-copied"); copyBtn.textContent = "Copy"; }, 1800);
              } catch { toast("Copy failed"); }
            };
          }
          animateOdometer(el.querySelector(".nz-odo-n"), srcList.length);
          animateOdometer(el.querySelector(".nz-odo-w"), webList.length);
        };
        const introHtml = msgs.innerHTML;
        if (chatHistory.length) {
          for (const m of chatHistory) {
            if (m.role === "user") {
              msgs.insertAdjacentHTML("beforeend", '<div class="nz-msg-user">' + esc(m.text) + '</div>');
            } else {
              const el = document.createElement("div");
              el.className = "nz-msg-ai";
              appendAiBubble(el, { answer: m.text, sources: m.sources || [], webSources: m.webSources || [] });
              msgs.appendChild(el);
            }
          }
          msgs.scrollTop = msgs.scrollHeight;
        }
        if (clearBtn) {
          clearBtn.onclick = () => {
            chatHistory = [];
            try { sessionStorage.removeItem(HIST_KEY); } catch (_) {}
            msgs.innerHTML = introHtml;
            toast("Chat cleared");
          };
        }

        // Open external links (Instagram, etc.) in a new tab
        const markExternalLinks = () => {
          document.querySelectorAll('a[href^="http://"], a[href^="https://"]').forEach((a) => {
            try {
              if (new URL(a.href).origin !== location.origin) {
                a.setAttribute("target", "_blank");
                a.setAttribute("rel", "noopener noreferrer");
              }
            } catch (_) {}
          });
        };
        markExternalLinks();
        document.addEventListener("nav", () => setTimeout(markExternalLinks, 40));

        // Keep tab title as "Notezz" on home (or "<page> — Notezz" on subpages)
        const syncDocTitle = () => {
          const t = (document.title || "").trim();
          if (location.pathname === "/" || t === "Home" || t === "Home — Notezz") {
            document.title = "Notezz";
          } else if (t && !t.includes("Notezz")) {
            document.title = t + " — Notezz";
          }
        };
        syncDocTitle();
        document.addEventListener("nav", () => setTimeout(syncDocTitle, 20));

        // Shift+Enter inserts a newline; Enter submits
        const autoSize = () => {
          input.style.height = "auto";
          input.style.height = Math.min(140, input.scrollHeight) + "px";
        };
        input.addEventListener("input", autoSize);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            if (form.requestSubmit) form.requestSubmit();
            else form.dispatchEvent(new Event("submit", { cancelable: true }));
          }
        });

        form.onsubmit = async (e) => {
          e.preventDefault();
          const q = input.value.trim();
          if (!q) return;
          input.value = "";
          autoSize();
          const priorHistory = chatHistory.slice(-10).map((m) => ({ role: m.role, text: m.text }));
          msgs.insertAdjacentHTML("beforeend", '<div class="nz-msg-user">' + esc(q) + '</div>');
          const pending = document.createElement("div");
          pending.className = "nz-msg-ai";
          pending.style.color = "#a1a1aa";
          pending.innerHTML = '<div style="font-size:11.5px;color:#a1a1aa">' + (useWeb ? "Searching notes + web…" : "Searching notes…") + '</div>' +
            '<div class="nz-skel"><div class="nz-skel-bar w92"></div><div class="nz-skel-bar w76"></div><div class="nz-skel-bar w52"></div></div>';
          msgs.appendChild(pending);
          msgs.scrollTop = msgs.scrollHeight;
          try {
            const res = await fetch("/api/rag", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: q, web: useWeb, history: priorHistory }) });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
            appendAiBubble(pending, data);
            chatHistory.push({ role: "user", text: q });
            chatHistory.push({ role: "assistant", text: data.answer, sources: data.sources || [], webSources: data.webSources || [] });
            saveHistory();
          } catch (err) {
            pending.style.color = "#ff9b9b";
            pending.textContent = "Error: " + (err.message || err);
            toast("Request failed");
          }
          // Scroll to the START of the AI reply instead of slamming to the bottom
          msgs.scrollTo({ top: Math.max(0, pending.offsetTop - msgs.offsetTop - 8), behavior: "smooth" });
        };

        // Close drawer smoothly when clicking an internal Notezz source link
        // (chat stays preserved in sessionStorage for when you reopen Ask AI).
        msgs.onclick = (e) => {
          const a = e.target && e.target.closest && e.target.closest("a.nz-src-link");
          if (a && a.getAttribute("target") !== "_blank") setOpen(false);
        };
      };
      window.__nzInitRag();
      if (!window.__nzNavInitBound) {
        window.__nzNavInitBound = true;
        document.addEventListener("nav", () => setTimeout(() => window.__nzInitRag(), 30));
      }
    </script>`;
}

const loginForm = (next, message = "") => `
  <p>Enter the password to access your private notes.</p>
  ${message}
  <form method="POST" action="/auth/login">
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
    <button type="submit">Unlock</button>
  </form>`;

// ---------- middleware ----------

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const secret = env.NOTEZZ_PASSWORD || "";

  // Fail closed when misconfigured.
  if (!secret) {
    return new Response("Password is not configured (set NOTEZZ_PASSWORD).", { status: 500 });
  }

  const secure = url.protocol === "https:";
  const token = getCookie(request, COOKIE_NAME);
  const authed = await verifySessionToken(token, secret);

  // CSRF check for POSTs.
  if (method === "POST") {
    const origin = request.headers.get("Origin");
    const fetchSite = request.headers.get("Sec-Fetch-Site");
    if (fetchSite !== "same-origin" && origin !== url.origin) {
      return forbidden();
    }
  }

  // --- login page ---
  if (path === "/login" && method === "GET") {
    const next = safePath(url.searchParams.get("next") || "/");
    if (authed) return redirect(next);
    const message = url.searchParams.get("error") === "1"
      ? '<p class="error">Incorrect password.</p>'
      : "";
    return page("Sign in", loginForm(next, message));
  }

  // --- login submit ---
  if (path === "/auth/login" && method === "POST") {
    let form;
    try {
      form = await request.formData();
    } catch {
      return redirect("/login?error=1");
    }
    const password = String(form.get("password") || "");
    const next = safePath(String(form.get("next") || "/"));
    if (!(await checkPassword(password, secret))) {
      return redirect(`/login?error=1&next=${encodeURIComponent(next)}`);
    }
    const newToken = await createSessionToken(secret);
    return redirect(next, sessionCookieHeader(newToken, secure));
  }

  // --- logout ---
  if (path === "/auth/logout" && method === "POST") {
    return redirect("/login", sessionCookieHeader("", secure, 0));
  }

  // --- everything else requires valid session cookie ---
  if (!authed) {
    const requested = safePath(path + url.search);
    return redirect(`/login?next=${encodeURIComponent(requested)}`);
  }

  // Serve the Quartz page / asset.
  const response = await context.next();
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "same-origin");
  headers.set("X-Robots-Tag", "noindex, nofollow");

  // Add the logout + Ask AI drawer + spider favicon + Notezz title to HTML only.
  const ct = response.headers.get("Content-Type") || "";
  if (ct.includes("text/html") && !path.startsWith("/api/")) {
    let html = await response.text();
    const spiderIcon =
      'data:image/svg+xml,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
        '<rect width="64" height="64" rx="14" fill="#121319"/>' +
        '<g stroke="#8b9cff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" fill="none">' +
        '<path d="M24 27L12 18l-4 8M23 32L10 31l-2 9M24 37L12 44l-1 10M27 42l-7 13"/>' +
        '<path d="M40 27l12-9 4 8M41 32l13-1 2 9M40 37l12 7 1 10M37 42l7 13"/>' +
        '</g>' +
        '<circle cx="32" cy="24" r="6" fill="#8b9cff"/>' +
        '<ellipse cx="32" cy="39" rx="9" ry="11" fill="#8b9cff"/>' +
        '<circle cx="29.5" cy="23" r="1.4" fill="#121319"/>' +
        '<circle cx="34.5" cy="23" r="1.4" fill="#121319"/>' +
        '</svg>'
      );
    // Replace existing icon links with our spider SVG favicon
    html = html.replace(/<link[^>]+rel=["'](?:shortcut )?icon["'][^>]*>/gi, "");
    const headInject = `<link rel="icon" type="image/svg+xml" href="${spiderIcon}">`;
    const headClose = html.indexOf("</head>");
    if (headClose >= 0) html = html.slice(0, headClose) + headInject + html.slice(headClose);
    // Rename Home tab title -> Notezz
    html = html.replace(/<title>\s*Home\s*<\/title>/i, "<title>Notezz</title>");

    const button = logoutButton();
    const at = html.lastIndexOf("</body>");
    const updated = at >= 0
      ? html.slice(0, at) + button + html.slice(at)
      : html + button;

    headers.delete("Content-Length");
    headers.delete("Content-Encoding");
    headers.delete("ETag");

    return new Response(updated, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
