// Alpha Team local server. Zero dependencies. Needs Node 18+.
// Run: node server.js   then open http://127.0.0.1:8787
const http = require("http"), fs = require("fs"), path = require("path");
const { execSync } = require("child_process");
// Which code is actually running here (short git sha of this checkout, "dev" if there is no git).
const BUILD = (() => { try { return execSync("git rev-parse --short HEAD", { cwd: __dirname, timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || "dev"; } catch { return "dev"; } })();
const AGENTS = require("./agents.js");
const PORT = +process.env.PORT || 8787;
const HOST = process.env.HOST || "127.0.0.1";
const GEMINI_BASE = process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com";
const OPENROUTER_BASE = process.env.OPENROUTER_BASE || "https://openrouter.ai/api";
// In-memory log ring (last 300 lines), also printed to the terminal. Shown in the UI via the "سجل" button.
const LOGS = [];
function log(...a) { const line = new Date().toLocaleTimeString("en-GB") + " " + a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" "); LOGS.push(line); if (LOGS.length > 300) LOGS.shift(); console.log(line); }
global.alphaLog = log;
const CFG_FILE = path.join(__dirname, "config.json");
const PUB = path.join(__dirname, "public");
const MODELS = ["gemini:gemini-3.5-flash-lite", "gemini:gemini-3.1-flash-lite", "gemini:gemini-3.6-flash", "gemini:gemini-3.8-flash", "gemini:gemini-3-flash-preview", "gemini:gemini-3.1-pro-preview",
  "gemini:gemini-4-hydrogen", "gemini:gemini-4-neon", "gemini:gemini-4-carbon",
  "openrouter:anthropic/claude-sonnet-5.5", "openrouter:openai/gpt-6-sol", "openrouter:google/gemini-4-hydrogen", "openrouter:deepseek/deepseek-v4.1-flash", "openrouter:x-ai/grok-4.7"];
const DEFAULT_MODEL = "gemini:gemini-3.5-flash-lite";
// Old names Google retired (2.5 family: "no longer available to new users", 2.0) are migrated on load.
const MIGRATE = { "gemini:gemini-2.5-flash": DEFAULT_MODEL, "gemini:gemini-2.5-flash-lite": DEFAULT_MODEL, "gemini:gemini-2.0-flash": DEFAULT_MODEL, "gemini:gemini-2.5-pro": "gemini:gemini-3.8-flash",
  "openrouter:anthropic/claude-sonnet-4.5": "openrouter:anthropic/claude-sonnet-5.5", "openrouter:openai/gpt-5": "openrouter:openai/gpt-6-sol", "openrouter:google/gemini-2.5-pro": "openrouter:google/gemini-4-hydrogen", "openrouter:deepseek/deepseek-chat-v3.1": "openrouter:deepseek/deepseek-v4.1-flash" };

function loadCfg() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CFG_FILE, "utf8")); } catch {}
  c = { geminiKeys: [], openrouterKey: "", defaultModel: DEFAULT_MODEL, models: {}, concurrency: 3, ...c };
  c.defaultModel = MIGRATE[c.defaultModel] || c.defaultModel;
  c.models = Object.fromEntries(Object.entries(c.models || {}).map(([k, v]) => [k, MIGRATE[v] || v]));
  return c;
}
function saveCfg(c) { fs.writeFileSync(CFG_FILE, JSON.stringify(c, null, 2), { mode: 0o600 }); }
const mask = k => k.length > 10 ? k.slice(0, 4) + "…" + k.slice(-4) : "••••";
const modelFor = (cfg, id) => cfg.models[id] || cfg.defaultModel;
const parseSpec = s => { const i = s.indexOf(":"); return i < 0 ? ["gemini", s] : [s.slice(0, i), s.slice(i + 1)]; };

let availableGemini = []; // last live ListModels result (bare model ids)
class ApiError extends Error { constructor(status, msg, retry, reason) { super(msg); this.status = status; this.retry = retry; this.reason = reason; } }
const cool = new Map(); let rr = 0; // key -> cooldown-until (ms) after a 429; rr rotates the starting key
const sleep = ms => new Promise(r => setTimeout(r, ms));
function retrySecs(j, r) {
  const d = (j.error?.details || []).find(x => String(x['@type'] || '').includes('RetryInfo'))?.retryDelay;
  const m = String(j.error?.message || '').match(/retry in ([\d.]+)s/i);
  const h = +r.headers.get('retry-after');
  return Math.ceil(parseFloat(d) || (m && parseFloat(m[1])) || h || 30);
}

async function callGemini(key, model, system, history, json = true) {
  const body = {
    contents: history.map(m => ({ role: m.role === "model" ? "model" : "user", parts: [{ text: m.text }] })),
    generationConfig: { temperature: 0.7, maxOutputTokens: 16000, ...(json ? { responseMimeType: "application/json" } : {}) }
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const r = await fetch(`${GEMINI_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { log(`gemini ${model} key ${mask(key)} -> ${r.status}: ${String(j.error?.message || r.statusText).slice(0, 160)}`); throw new ApiError(r.status, j.error?.message || r.statusText, r.status === 429 ? retrySecs(j, r) : undefined); }
  const t = j.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
  const fr = j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason || "";
  if (!t || fr === "MAX_TOKENS" || fr === "MALFORMED_RESPONSE") { log(`gemini ${model} key ${mask(key)} -> 502 empty/cut reply (${fr || "no reason"})`); throw new ApiError(502, "empty or cut-off response: " + (fr || "unknown"), undefined, fr || "EMPTY"); }
  return t;
}
async function callOpenRouter(key, model, system, history, json = true) {
  const r = await fetch(`${OPENROUTER_BASE}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "X-Title": "Alpha Team" },
    body: JSON.stringify({ model, max_tokens: 12000, ...(json ? { response_format: { type: "json_object" } } : {}),
      messages: [{ role: "system", content: system || "" }, ...history.map(m => ({ role: m.role === "model" ? "assistant" : "user", content: m.text }))] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, j.error?.message || r.statusText);
  const t = j.choices?.[0]?.message?.content || "";
  if (!t) throw new ApiError(502, "empty response");
  return t;
}
const isKeyBad = e => [401, 403].includes(e.status) || (e.status === 400 && /api key/i.test(e.message));
// Gemini: round-robin over keys, skip keys cooling down after a 429, wait (max 70s) only if every key is cooling.
async function callModel(cfg, spec, system, history, offset = 0, json = true, onlyKeys = null) {
  const [provider, model] = parseSpec(spec);
  if (provider === "openrouter") {
    if (!cfg.openrouterKey) throw new ApiError(0, "مفيش مفتاح OpenRouter متسجل");
    return callOpenRouter(cfg.openrouterKey, model, system, history, json);
  }
  const keys = onlyKeys || cfg.geminiKeys;
  if (!keys.length) throw new ApiError(0, "مفيش مفتاح چيمناي متسجل");
  const start = (rr++ + offset) % keys.length;
  const order = keys.map((_, i) => keys[(start + i) % keys.length]);
  const now = Date.now();
  const ready = order.filter(k => (cool.get(k) || 0) <= now), cooling = order.filter(k => (cool.get(k) || 0) > now).sort((a, b) => cool.get(a) - cool.get(b));
  if (!ready.length) await sleep(Math.min(70000, cool.get(cooling[0]) - now + 300));
  let last;
  for (const k of [...ready, ...cooling]) {
    try { return await callGemini(k, model, system, history, json); }
    catch (e) {
      last = e;
      if (e.status === 429) { cool.set(k, Date.now() + (e.retry || 30) * 1000); continue; }
      if (e.status === 500 || e.status === 502 || e.status === 503 || isKeyBad(e)) continue;
      break;
    }
  }
  if (last && last.status === 429) { const soon = Math.min(...order.map(k => cool.get(k) || 0)); last.retry = Math.max(1, Math.ceil((soon - Date.now()) / 1000)); }
  throw last;
}

function extractJson(t) {
  t = t.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  return { thought: "", messages: [{ to: "lead", kind: "update", text: t.slice(0, 600) }], artifacts: [], done: false };
}

function publicCfg(cfg) {
  return {
    geminiKeys: cfg.geminiKeys.map(mask), openrouterSet: !!cfg.openrouterKey, openrouterMasked: cfg.openrouterKey ? mask(cfg.openrouterKey) : "",
    defaultModel: cfg.defaultModel, models: cfg.models, modelChoices: availableGemini.length ? [...availableGemini.map(m => "gemini:" + m), ...MODELS.filter(m => m.startsWith("openrouter:"))] : MODELS,
    agents: AGENTS.map(({ id, name, role, emoji, color }) => ({ id, name, role, emoji, color, model: modelFor(cfg, id) }))
  };
}
async function fetchGeminiList(cfg) {
  const errors = [];
  for (const k of cfg.geminiKeys) {
    try {
      const r = await fetch(`${GEMINI_BASE}/v1beta/models?pageSize=200`, { headers: { "x-goog-api-key": k } });
      const j = await r.json();
      if (!r.ok) throw new ApiError(r.status, j.error?.message || r.statusText);
      const list = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes("generateContent") && /^models\/gemini-/.test(m.name) && !/tts|image|live|audio|embed|transcribe|omni|computer-use/.test(m.name)).map(m => m.name.replace("models/", ""));
      if (list.length) availableGemini = list;
      return { list, errors };
    } catch (e) { errors.push("Gemini: " + explain(e)); }
  }
  return { list: [], errors };
}
const PREFERRED = ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-3.5-flash-lite"];
const ping0 = [{ role: "user", text: "Reply with the single word: ok" }];
// Does this model actually answer for this account? 429 means it exists (just rate limited). 404 means no.
async function probe(cfg, model) {
  let last;
  for (const k of cfg.geminiKeys) {
    try { await callGemini(k, model, "", ping0, false); return { ok: true }; }
    catch (e) { last = e; if (e.status === 429) return { ok: true, limited: true }; if (e.status === 404) return { ok: false, status: 404 }; if (!isKeyBad(e)) return { ok: false, status: e.status }; }
  }
  return { ok: false, status: last && last.status };
}
// Pick models from Google's live ListModels, then confirm with a real call. Fixes default and per-agent models.
async function autoFix(cfg, doProbe) {
  const g = await fetchGeminiList(cfg); const list = g.list; const fixed = []; const notes = [...g.errors];
  if (!list.length) return { fixed, notes, list };
  const has = m => list.includes(m);
  const cache = {};
  const works = async m => (cache[m] ??= doProbe ? (await probe(cfg, m)).ok : true);
  const dm = parseSpec(cfg.defaultModel);
  if (dm[0] === "gemini" && !(has(dm[1]) && await works(dm[1]))) {
    const cands = [...PREFERRED.filter(has), ...list.filter(m => !PREFERRED.includes(m) && !/^gemini-2\./.test(m)), ...list.filter(m => /^gemini-2\./.test(m))];
    let pick = null; for (const c of cands.slice(0, 8)) { if (await works(c)) { pick = c; break; } }
    if (pick) { notes.push(`الموديل الافتراضي اتغير من ${cfg.defaultModel} إلى gemini:${pick}`); cfg.defaultModel = "gemini:" + pick; }
  }
  for (const a of AGENTS) {
    const spec = cfg.models[a.id]; if (!spec) continue;
    const [p, m] = parseSpec(spec);
    if (p === "gemini" && !(has(m) && await works(m))) { cfg.models[a.id] = cfg.defaultModel; fixed.push({ id: a.id, name: a.name, from: spec }); }
  }
  return { fixed, notes, list };
}
const explainBase = e => e.reason ? ({ MAX_TOKENS: `الرد اتقطع لأنه وصل حد الطول (MAX_TOKENS)`, MALFORMED_RESPONSE: `جوجل رجّع رد معطوب (MALFORMED_RESPONSE)`, SAFETY: `جوجل حجب الرد (SAFETY)`, EMPTY: `جوجل رجّع رد فاضي` }[e.reason] || `جوجل رجّع رد فاضي أو غير مكتمل (${e.reason})`) : e.status === 0 ? e.message : e.status === 401 || e.status === 403 || (e.status === 400 && /api key/i.test(e.message)) ? `مفتاح مرفوض (${e.status === 400 ? 400 : e.status}): ${e.message}` : e.status === 429 ? `حد الدقيقة/الكوتا (429)، هيشتغل تاني بعد ~${Math.ceil(e.retry || 30)} ثانية: ${e.message}` : e.status === 404 ? `الموديل مش موجود (404): ${e.message}` : `خطأ ${e.status || ""}: ${e.message}`;

const explain = e => {
  let m = explainBase(e);
  if (e.status === 404 && availableGemini.length) m += ` | موديلات متاحة عندك: ${availableGemini.slice(0, 5).join("، ")}`;
  return m;
};

async function runTest(cfg) {
  const ping = [{ role: "user", text: "Reply with the single word: ok" }];
  const out = { keys: [], openrouter: null, agents: [] };
  if (!availableGemini.length && cfg.geminiKeys.length) await fetchGeminiList(cfg);
  const goodKeys = [];
  const defModel = parseSpec(cfg.defaultModel)[0] === "gemini" ? parseSpec(cfg.defaultModel)[1] : parseSpec(DEFAULT_MODEL)[1];
  await Promise.all(cfg.geminiKeys.map(async (k, i) => {
    try { await callGemini(k, defModel, "", ping, false); out.keys[i] = { index: i + 1, key: mask(k), model: defModel, ok: true, message: "شغال" }; goodKeys[i] = k; }
    catch (e) {
      if (e.status === 429) { out.keys[i] = { index: i + 1, key: mask(k), model: defModel, ok: true, warn: true, status: 429, message: `مفتاح سليم لكن وصل حد الدقيقة (429). هيشتغل تاني بعد ~${Math.ceil(e.retry || 30)} ثانية. ${e.message}` }; goodKeys[i] = k; cool.set(k, Date.now() + (e.retry || 30) * 1000); }
      else out.keys[i] = { index: i + 1, key: mask(k), model: defModel, ok: false, status: e.status, message: explain(e) };
    }
  }));
  if (out.keys.some(k => k && k.status === 404) && !availableGemini.length) { await fetchGeminiList(cfg); out.keys.forEach(k => { if (k && !k.ok && k.status === 404) k.message += ` | موديلات متاحة عندك: ${availableGemini.slice(0, 5).join('، ')}`; }); }
  const good = goodKeys.filter(Boolean);
  if (cfg.openrouterKey) {
    const spec = Object.values({ ...cfg.models }).concat(cfg.defaultModel).find(s => s.startsWith("openrouter:")) || "openrouter:google/gemini-4-hydrogen";
    try { await callOpenRouter(cfg.openrouterKey, parseSpec(spec)[1], "", ping, false); out.openrouter = { ok: true, message: "شغال" }; }
    catch (e) { out.openrouter = { ok: false, status: e.status, message: explain(e) }; }
  }
  const testAgent = async (a, idx) => {
    const spec = modelFor(cfg, a.id);
    const row = { id: a.id, name: a.name, role: a.role, model: spec };
    const isG = parseSpec(spec)[0] === "gemini";
    try {
      if (isG && !good.length) { const f = out.keys.find(k => k && !k.ok); throw new ApiError(0, f ? `كل مفاتيح چيمناي فشلت. أول خطأ: ${f.message}` : "مفيش مفتاح چيمناي متسجل"); }
      try { await callModel(cfg, spec, "", ping, idx, false, isG ? good : null); }
      catch (e) { if (e.status !== 429) throw e; await sleep(Math.min(45, e.retry || 20) * 1000); await callModel(cfg, spec, "", ping, idx, false, isG ? good : null); }
      out.agents.push({ ...row, ok: true, message: "شغال" });
    } catch (e) {
      if (e.status === 429) out.agents.push({ ...row, ok: true, warn: true, status: 429, message: `الموديل موجود والمفتاح سليم، لكن وصل حد الدقيقة (429). هيشتغل تاني بعد ~${Math.ceil(e.retry || 30)} ثانية.` });
      else out.agents.push({ ...row, ok: false, status: e.status, message: explain(e) });
    }
  };
  { let next = 0; const pool = Array.from({ length: 3 }, async () => { while (next < AGENTS.length) { const i = next++; await testAgent(AGENTS[i], i); } }); await Promise.all(pool); }
  out.agents.sort((a, b) => AGENTS.findIndex(x => x.id === a.id) - AGENTS.findIndex(x => x.id === b.id));
  out.allOk = out.agents.every(a => a.ok);
  out.workingKeys = good.length;
  return out;
}

const readBody = req => new Promise((res, rej) => { let b = ""; req.on("data", d => { b += d; if (b.length > 5e6) req.destroy(); }); req.on("end", () => res(b)); req.on("error", rej); });
const send = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); };
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml" };

const DATA = path.join(__dirname, "data");
const engine = require("./engine.js")({ AGENTS, loadCfg, callModel, extractJson, parseSpec, modelFor, explain, dataDir: DATA });
let lastTest = null; // gate: runs only start after a real connection test passed for the current settings
const cfgHash = c => JSON.stringify([c.geminiKeys, c.openrouterKey, c.defaultModel, c.models]);

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (url.pathname.startsWith("/api/") && !/\/events$|^\/api\/logs$/.test(url.pathname)) { const t0 = Date.now(); res.on("finish", () => log(`${req.method} ${url.pathname} -> ${res.statusCode} (${Date.now() - t0}ms)`)); }
    if (url.pathname.startsWith("/api/")) {
      const cfg = loadCfg();
      if (req.method !== "GET" && req.headers["x-alpha"] !== "1") return send(res, 403, { error: "missing x-alpha header" });
      if (url.pathname === "/api/config" && req.method === "GET") return send(res, 200, publicCfg(cfg));
      if (url.pathname === "/api/config" && req.method === "POST") {
        const b = JSON.parse(await readBody(req) || "{}");
        // geminiKeys: array of new raw keys to ADD/REPLACE (blank lines ignored); keepKeys: indexes (1-based) to keep from the stored list.
        if (Array.isArray(b.geminiKeysRaw)) cfg.geminiKeys = b.geminiKeysRaw.map(s => String(s).trim()).filter(Boolean);
        if (Array.isArray(b.keepKeys)) cfg.geminiKeys = [...b.keepKeys.map(i => cfg.geminiKeys[i - 1]).filter(Boolean), ...(b.addKeys || []).map(s => String(s).trim()).filter(Boolean)];
        if (typeof b.openrouterKey === "string") cfg.openrouterKey = b.openrouterKey.trim();
        if (b.clearOpenrouter) cfg.openrouterKey = "";
        if (typeof b.defaultModel === "string" && b.defaultModel) cfg.defaultModel = b.defaultModel;
        if (b.models && typeof b.models === "object") cfg.models = Object.fromEntries(Object.entries(b.models).filter(([k, v]) => AGENTS.some(a => a.id === k) && v));
        saveCfg(cfg); lastTest = null;
        let af = { fixed: [], notes: [] };
        if (cfg.geminiKeys.length) { try { af = await autoFix(cfg, true); if (af.fixed.length || af.notes.some(n => n.includes('اتغير'))) saveCfg(cfg); } catch {} }
        return send(res, 200, { ...publicCfg(cfg), fixed: af.fixed, notes: af.notes });
      }
      if (url.pathname === "/api/test" && req.method === "POST") { const af = cfg.geminiKeys.length ? await autoFix(cfg, true) : { fixed: [], notes: [] }; if (af.fixed.length || af.notes.some(n => n.includes("اتغير"))) saveCfg(cfg); const t = await runTest(cfg); t.fixed = af.fixed; t.notes = af.notes; t.at = Date.now(); lastTest = { ok: t.allOk, hash: cfgHash(cfg) }; return send(res, 200, t); }
      if (url.pathname === "/api/models" && req.method === "GET") {
        const out = { gemini: [], openrouter: [], errors: [] };
        const g = await fetchGeminiList(cfg); out.gemini = g.list.map(m => "gemini:" + m); out.errors.push(...g.errors);
        if (g.list.length) { const before = JSON.stringify([cfg.defaultModel, cfg.models]); const af = await autoFix(cfg, true); out.fixed = af.fixed; out.notes = af.notes; if (JSON.stringify([cfg.defaultModel, cfg.models]) !== before) { saveCfg(cfg); lastTest = null; } out.defaultModel = cfg.defaultModel; }
        try {
          const r = await fetch(`${OPENROUTER_BASE}/v1/models`); const j = await r.json();
          out.openrouter = (j.data || []).map(m => m.id).filter(id => !id.includes(":") && /^(anthropic|openai|google|deepseek|x-ai|meta-llama|qwen|mistralai)\//.test(id)).slice(0, 80).map(id => "openrouter:" + id);
        } catch (e) { out.errors.push("OpenRouter: " + e.message); }
        return send(res, 200, out);
      }
      if (url.pathname === "/api/logs" && req.method === "GET") { const n = Math.min(300, +url.searchParams.get("n") || 50); return send(res, 200, { lines: LOGS.slice(-n) }); }
      if (url.pathname === "/api/version" && req.method === "GET") {
        let remote = null, err = BUILD === "dev" ? "مفيش معلومات git في مجلد السيرفر، فمش عارف نسختك" : null;
        if (!err) try {
          const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 5000);
          const r = await fetch("https://api.github.com/repos/moazmmu988-wq/Alpha-Team/commits/main", { headers: { "user-agent": "alpha-team", accept: "application/vnd.github+json" }, signal: ctl.signal });
          clearTimeout(to);
          const j = await r.json().catch(() => ({})); remote = j.sha || null; if (!remote) err = "رد غير متوقع من GitHub";
        } catch (e) { err = "مش قادر أوصل GitHub: " + e.message; }
        return send(res, 200, { build: BUILD, remote, upToDate: !!(remote && String(remote).startsWith(BUILD)), error: err });
      }
      if (url.pathname === "/api/state") { const lr = engine.latest(); return send(res, 200, { build: BUILD, tested: !!(lastTest && lastTest.ok && lastTest.hash === cfgHash(cfg)), latest: lr ? { id: lr.id, status: lr.status, turns: lr.turns, prompt: String(lr.prompt || "").slice(0, 120), stalled: lr.stalled || null } : null }); }
      if (url.pathname === "/api/runs" && req.method === "GET") return send(res, 200, { runs: engine.list() });
      if (url.pathname === "/api/run" && req.method === "POST") {
        if (!(lastTest && lastTest.ok && lastTest.hash === cfgHash(cfg))) return send(res, 409, { error: "اعمل اختبار الاتصال الأول وخليه ينجح لكل الوكلاء" });
        const b = JSON.parse(await readBody(req) || "{}");
        if (!b.prompt || !String(b.prompt).trim()) return send(res, 400, { error: "prompt فاضي" });
        const run = engine.createRun(String(b.prompt).trim());
        return send(res, 200, { id: run.id });
      }
      let m = url.pathname.match(/^\/api\/run\/(\w+)(?:\/(events|pause|resume|stop|continue))?$/);
      if (m) {
        const run = engine.get(m[1]); if (!run) return send(res, 404, { error: "run not found" });
        if (m[2] === "events") { const after = +url.searchParams.get("after") || 0; return send(res, 200, { status: run.status, paused: run.paused, turns: run.turns, stalled: run.stalled || null, files: Object.keys(run.files), events: run.events.slice(after) }); }
        if (m[2]) {
          if (m[2] === "continue" && !(run.status === "stalled" || run.status === "failed")) return send(res, 409, { error: "الـ run مش واقف، مفيش حاجة نكملها" });
          engine.control(run, m[2]); return send(res, 200, { ok: true, status: run.status });
        }
        return send(res, 200, { id: run.id, status: run.status });
      }
      return send(res, 404, { error: "not found" });
    }
    const pv = url.pathname.match(/^\/preview\/(\w+)\/?([^/]*)$/);
    if (pv) {
      const run = engine.get(pv[1]); const name = pv[2] || "index.html";
      if (!run || !(name in run.files)) { res.writeHead(404); return res.end("no such file"); }
      res.writeHead(200, { "content-type": MIME[path.extname(name)] || "text/plain; charset=utf-8", "cache-control": "no-store" });
      return res.end(run.files[name]);
    }
    let p = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    const f = path.normalize(path.join(PUB, p));
    if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "content-type": MIME[path.extname(f)] || "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(f).pipe(res);
  } catch (e) { log("server error: " + (e.stack || e).toString().slice(0, 300)); send(res, 500, { error: String(e.message || e) }); }
}).listen(PORT, HOST, () => log(`Alpha Team شغال: http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT} · نسخة ${BUILD}`));

