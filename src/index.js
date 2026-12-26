import { DurableObject } from "cloudflare:workers";

const COLORS = ["#FFC53D", "#FF7A59", "#5BD19A", "#5CB8FF", "#C79BFF", "#FF8FC0"];
const json = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

export default {
  async fetch(req, env) {
    const p = new URL(req.url).pathname;
    if (p === "/ws" || p.startsWith("/api/")) return env.REGIE.get(env.REGIE.idFromName("abend")).fetch(req);
    return new Response("Nicht gefunden", { status: 404 });
  },
};

const START = {
  title: "Quizabend",
  pauseTitle: "Gleich geht’s weiter",
  pauseText: "Tablet einfach liegen lassen. Das nächste Quiz öffnet sich von selbst.",
  standbyId: null, liveId: null, nonce: 0,
  quizzes: [
    { id: "q1", name: "Kahoot", color: COLORS[0], hostUrl: "https://create.kahoot.it/", playerUrl: "https://kahoot.it/?pin={pin}", hostMode: "tab", playerMode: "auto", hostOk: null, playerOk: null, pin: "", done: false },
    { id: "q2", name: "Eigenes Quiz", color: COLORS[1], hostUrl: "", playerUrl: "", hostMode: "auto", playerMode: "auto", hostOk: null, playerOk: null, pin: "", done: false },
  ],
};

const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function hash(pw, salt) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 100000 }, k, 256));
}
const text = (v, n) => String(v ?? "").trim().slice(0, n);
function cleanUrl(v) {
  let s = text(v, 1000);
  if (!s) return "";
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s) || /^[^/]+:\d/.test(s)) s = "https://" + s;
  try {
    const u = new URL(s.replaceAll("{pin}", "0"));
    return u.protocol === "https:" || u.protocol === "http:" ? s : "";
  } catch { return ""; }
}
const embeds = (mode, ok) => (mode === "embed" ? true : mode === "tab" ? false : ok !== false);

// Schaut nach, ob eine Seite das Einbetten erlaubt. true / false / null (unklar)
async function checkEmbed(url, origin) {
  if (!url) return null;
  try {
    const r = await fetch(url.replaceAll("{pin}", ""), {
      signal: AbortSignal.timeout(7000),
      headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36", accept: "text/html" },
    });
    r.body?.cancel();
    const fa = (r.headers.get("content-security-policy") || "").match(/frame-ancestors([^;,]*)/i);
    if (fa) return fa[1].trim().toLowerCase().split(/\s+/).some((s) => s === "*" || s === "https:" || s === origin);
    if (/deny|sameorigin/i.test(r.headers.get("x-frame-options") || "")) return false;
    return r.ok ? true : null;
  } catch { return null; }
}

export class Regie extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.fails = [];
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get("state")) || structuredClone(START);
      this.auth = (await ctx.storage.get("auth")) || { salt: "", hash: "", tokens: [] };
    });
  }
  get configured() { return !!(this.env.ADMIN_PASSWORD || this.auth.hash); }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      if (req.headers.get("upgrade") !== "websocket") return new Response("WebSocket erwartet", { status: 426 });
      const role = url.searchParams.get("role") === "admin" ? "admin" : "tablet";
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [role]);
      server.serializeAttachment({ role, ok: false, origin: url.origin });
      if (role === "tablet") { server.send(JSON.stringify(this.tabletView())); this.toAdmins(); }
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/api/status") return json({ configured: this.configured });
    if (req.method !== "POST") return json({ error: "Nicht gefunden" }, 404);
    const body = await req.json().catch(() => ({}));
    const pw = String(body.password || "").slice(0, 200);
    if (url.pathname === "/api/setup") {
      if (this.configured) return json({ error: "Es gibt schon ein Passwort. Bitte normal anmelden." }, 409);
      if (pw.length < 6) return json({ error: "Bitte mindestens 6 Zeichen." }, 400);
      const salt = crypto.randomUUID();
      const h = await hash(pw, salt);
      if (this.configured) return json({ error: "Es gibt schon ein Passwort." }, 409);
      this.auth.salt = salt; this.auth.hash = h;
      return json({ token: await this.newToken() });
    }
    if (url.pathname === "/api/login") {
      const now = Date.now();
      this.fails = this.fails.filter((t) => now - t < 60000);
      if (this.fails.length >= 30) return json({ error: "Zu viele Versuche. Bitte eine Minute warten." }, 429);
      const good = this.env.ADMIN_PASSWORD
        ? (await hash(pw, "x")) === (await hash(this.env.ADMIN_PASSWORD, "x"))
        : !!this.auth.hash && (await hash(pw, this.auth.salt)) === this.auth.hash;
      if (!good) { this.fails.push(now); return json({ error: "Das Passwort stimmt nicht." }, 401); }
      return json({ token: await this.newToken() });
    }
    return json({ error: "Nicht gefunden" }, 404);
  }
  async newToken() {
    const t = hex(crypto.getRandomValues(new Uint8Array(24)));
    this.auth.tokens = [...this.auth.tokens, t].slice(-20);
    await this.ctx.storage.put("auth", this.auth);
    return t;
  }

  find(id) { return this.s.quizzes.find((q) => q.id === id); }
  tabletView() {
    const s = this.s, l = this.find(s.liveId), n = this.find(s.standbyId);
    return {
      title: s.title, pauseTitle: s.pauseTitle, pauseText: s.pauseText, nonce: s.nonce,
      rounds: s.quizzes.map((q) => ({ color: q.color, done: q.done })),
      next: n ? { id: n.id, name: n.name, color: n.color } : null,
      live: l ? { id: l.id, name: l.name, color: l.color, url: l.playerUrl.replaceAll("{pin}", encodeURIComponent(l.pin)), embed: embeds(l.playerMode, l.playerOk) } : null,
    };
  }
  adminView(gone) {
    const now = Date.now();
    const tablets = this.ctx.getWebSockets("tablet").filter((w) => {
      if (w === gone || w.readyState !== 1) return false;
      const t = this.ctx.getWebSocketAutoResponseTimestamp(w);
      return !t || now - t.getTime() < 90000;
    }).length;
    return { ...this.s, tablets, quizzes: this.s.quizzes.map((q) => ({ ...q, hostEmbed: embeds(q.hostMode, q.hostOk), playerEmbed: embeds(q.playerMode, q.playerOk) })) };
  }
  toAdmins(gone) {
    const m = JSON.stringify(this.adminView(gone));
    for (const w of this.ctx.getWebSockets("admin")) if (w.deserializeAttachment()?.ok) try { w.send(m); } catch {}
  }
  async commit() {
    await this.ctx.storage.put("state", this.s);
    const m = JSON.stringify(this.tabletView());
    for (const w of this.ctx.getWebSockets("tablet")) try { w.send(m); } catch {}
    this.toAdmins();
  }
  async check(q, origin) {
    const { hostUrl, playerUrl } = q;
    const [h, p] = await Promise.all([checkEmbed(hostUrl, origin), checkEmbed(playerUrl, origin)]);
    const cur = this.find(q.id);
    if (!cur) return;
    if (cur.hostUrl === hostUrl) cur.hostOk = h;
    if (cur.playerUrl === playerUrl) cur.playerOk = p;
    await this.commit();
  }

  async webSocketMessage(ws, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const att = ws.deserializeAttachment() || {};
    if (att.role !== "admin") return;
    if (m.t === "auth") {
      const ok = this.auth.tokens.includes(m.token);
      ws.serializeAttachment({ ...att, ok });
      ws.send(JSON.stringify(ok ? this.adminView() : { denied: true }));
      if (ok) for (const x of [...this.s.quizzes]) if ((x.playerUrl && x.playerOk === null) || (x.hostUrl && x.hostOk === null)) await this.check(x, att.origin);
      return;
    }
    if (!att.ok) return;
    const s = this.s, q = this.find(m.id);
    if (m.t === "standby") { if (!q) return; s.standbyId = s.standbyId === q.id && m.toggle ? null : q.id; }
    else if (m.t === "go") {
      if (!q || !q.playerUrl) return;
      const old = this.find(s.liveId);
      if (old && old !== q) old.done = true;
      s.liveId = q.id; s.standbyId = q.id; q.done = false;
    }
    else if (m.t === "stop") { const l = this.find(s.liveId); if (l) l.done = true; s.liveId = null; s.standbyId = null; }
    else if (m.t === "pin") { if (!q) return; q.pin = text(m.pin, 40).replace(/\s/g, ""); }
    else if (m.t === "done") { if (!q) return; q.done = !!m.done; }
    else if (m.t === "reload") s.nonce++;
    else if (m.t === "reset") { s.quizzes.forEach((x) => { x.done = false; x.pin = ""; }); s.liveId = s.standbyId = null; }
    else if (m.t === "settings") { s.title = text(m.title, 60) || "Quizabend"; s.pauseTitle = text(m.pauseTitle, 80); s.pauseText = text(m.pauseText, 240); }
    else if (m.t === "delete") {
      if (!q) return;
      s.quizzes = s.quizzes.filter((x) => x !== q);
      if (s.liveId === q.id) s.liveId = null;
      if (s.standbyId === q.id) s.standbyId = null;
    }
    else if (m.t === "move") {
      const i = s.quizzes.indexOf(q), j = i + (m.dir < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= s.quizzes.length) return;
      [s.quizzes[i], s.quizzes[j]] = [s.quizzes[j], s.quizzes[i]];
    }
    else if (m.t === "save") {
      let x = q;
      if (!x) {
        if (s.quizzes.length >= 24) return;
        x = { id: "q" + crypto.randomUUID().slice(0, 8), pin: "", done: false, hostOk: null, playerOk: null };
        s.quizzes.push(x);
      }
      const mode = (v) => (["auto", "embed", "tab"].includes(v) ? v : "auto");
      const h = cleanUrl(m.hostUrl), p = cleanUrl(m.playerUrl);
      if (h !== x.hostUrl) x.hostOk = null;
      if (p !== x.playerUrl) x.playerOk = null;
      Object.assign(x, { name: text(m.name, 60) || "Quiz", color: COLORS.includes(m.color) ? m.color : COLORS[0], hostUrl: h, playerUrl: p, hostMode: mode(m.hostMode), playerMode: mode(m.playerMode) });
      await this.commit();
      return this.check(x, att.origin);
    }
    else if (m.t === "check") { if (q) await this.check(q, att.origin); return; }
    else return;
    await this.commit();
  }
  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch {} this.toAdmins(ws); }
  webSocketError(ws) { this.toAdmins(ws); }
}
