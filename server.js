// Alpha Team local server. Zero dependencies. Needs Node 18+.
// Run: node server.js   then open http://127.0.0.1:8787
const http = require("http"), fs = require("fs"), path = require("path");
const AGENTS = require("./agents.js");
const PORT = +process.env.PORT || 8787;
const HOST = process.env.HOST || "127.0.0.1";
const GEMINI_BASE = process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com";
const OPENROUTER_BASE = process.env.OPENROUTER_BASE || "https://openrouter.ai/api";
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
class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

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
  if (!r.ok) throw new ApiError(r.status, j.error?.message || r.statusText);
  const t = j.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
  if (!t) throw new ApiError(502, "empty response: " + (j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason || "unknown"));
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
// Try each Gemini key in rotation (starting from a per-agent offset) on quota/overload errors.
async function callModel(cfg, spec, system, history, offset = 0, json = true, onlyKeys = null) {
  const [provider, model] = parseSpec(spec);
  if (provider === "openrouter") {
    if (!cfg.openrouterKey) throw new ApiError(0, "مفيش مفتاح OpenRouter متسجل");
    return callOpenRouter(cfg.openrouterKey, model, system, history, json);
  }
  const keys = onlyKeys || cfg.geminiKeys;
  if (!keys.length) throw new ApiError(0, "مفيش مفتاح چيمناي متسجل");
  let last;
  for (let i = 0; i < keys.length; i++) {
    try { return await callGemini(keys[(offset + i) % keys.length], model, system, history, json); }
    catch (e) { last = e; const keyBad = [401, 403].includes(e.status) || (e.status === 400 && /api key/i.test(e.message)); if (![429, 500, 503].includes(e.status) && !keyBad) break; }
  }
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
    defaultModel: cfg.defaultModel, models: cfg.models, modelChoices: MODELS,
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
const PREFERRED = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.6-flash", "gemini-3.8-flash", "gemini-3-flash-preview", "gemini-4-hydrogen"];
// Replace any agent/default Gemini model that Google's live list does not contain.
function fixModels(cfg, list) {
  const fixed = []; const has = m => list.includes(m);
  let def = parseSpec(cfg.defaultModel);
  if (def[0] === "gemini" && !has(def[1])) { const pick = PREFERRED.find(has) || list[0]; if (pick) { cfg.defaultModel = "gemini:" + pick; } }
  const dm = parseSpec(cfg.defaultModel);
  for (const a of AGENTS) {
    const spec = cfg.models[a.id]; if (!spec) { continue; }
    const [p, m] = parseSpec(spec);
    if (p === "gemini" && !has(m)) { cfg.models[a.id] = cfg.defaultModel; fixed.push({ id: a.id, name: a.name, from: spec }); }
  }
  // agents with no explicit model follow the default; if default is gemini and missing we already replaced it
  return fixed;
}
const explainBase = e => e.status === 0 ? e.message : e.status === 401 || e.status === 403 || (e.status === 400 && /api key/i.test(e.message)) ? `مفتاح مرفوض (${e.status === 400 ? 400 : e.status}): ${e.message}` : e.status === 429 ? `الكوتا خلصت (429): ${e.message}` : e.status === 404 ? `الموديل مش موجود (404): ${e.message}` : `خطأ ${e.status || ""}: ${e.message}`;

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
    catch (e) { out.keys[i] = { index: i + 1, key: mask(k), model: defModel, ok: false, status: e.status, message: explain(e) }; }
  }));
  if (out.keys.some(k => k && k.status === 404) && !availableGemini.length) { await fetchGeminiList(cfg); out.keys.forEach(k => { if (k && !k.ok && k.status === 404) k.message += ` | موديلات متاحة عندك: ${availableGemini.slice(0, 5).join('، ')}`; }); }
  const good = goodKeys.filter(Boolean);
  if (cfg.openrouterKey) {
    const spec = Object.values({ ...cfg.models }).concat(cfg.defaultModel).find(s => s.startsWith("openrouter:")) || "openrouter:google/gemini-4-hydrogen";
    try { await callOpenRouter(cfg.openrouterKey, parseSpec(spec)[1], "", ping, false); out.openrouter = { ok: true, message: "شغال" }; }
    catch (e) { out.openrouter = { ok: false, status: e.status, message: explain(e) }; }
  }
  await Promise.all(AGENTS.map(async (a, idx) => {
    const spec = modelFor(cfg, a.id);
    const row = { id: a.id, name: a.name, role: a.role, model: spec };
    try {
      if (parseSpec(spec)[0] === "gemini" && !good.length) { const f = out.keys.find(k => k && !k.ok); throw new ApiError(0, f ? `كل مفاتيح چيمناي فشلت. أول خطأ: ${f.message}` : "مفيش مفتاح چيمناي متسجل"); };
      await callModel(cfg, spec, "", ping, idx, false, parseSpec(spec)[0] === "gemini" ? good : null);
      out.agents.push({ ...row, ok: true, message: "شغال" });
    } catch (e) { out.agents.push({ ...row, ok: false, status: e.status, message: explain(e) }); }
  }));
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
        return send(res, 200, publicCfg(cfg));
      }
      if (url.pathname === "/api/test" && req.method === "POST") { const t = await runTest(cfg); t.at = Date.now(); lastTest = { ok: t.allOk, hash: cfgHash(cfg) }; return send(res, 200, t); }
      if (url.pathname === "/api/models" && req.method === "GET") {
        const out = { gemini: [], openrouter: [], errors: [] };
        const g = await fetchGeminiList(cfg); out.gemini = g.list.map(m => "gemini:" + m); out.errors.push(...g.errors);
        if (g.list.length) { const before = JSON.stringify([cfg.defaultModel, cfg.models]); out.fixed = fixModels(cfg, g.list); if (JSON.stringify([cfg.defaultModel, cfg.models]) !== before) { saveCfg(cfg); lastTest = null; } out.defaultModel = cfg.defaultModel; }
        try {
          const r = await fetch(`${OPENROUTER_BASE}/v1/models`); const j = await r.json();
          out.openrouter = (j.data || []).map(m => m.id).filter(id => !id.includes(":") && /^(anthropic|openai|google|deepseek|x-ai|meta-llama|qwen|mistralai)\//.test(id)).slice(0, 80).map(id => "openrouter:" + id);
        } catch (e) { out.errors.push("OpenRouter: " + e.message); }
        return send(res, 200, out);
      }
      if (url.pathname === "/api/state") return send(res, 200, { tested: !!(lastTest && lastTest.ok && lastTest.hash === cfgHash(cfg)) });
      if (url.pathname === "/api/run" && req.method === "POST") {
        if (!(lastTest && lastTest.ok && lastTest.hash === cfgHash(cfg))) return send(res, 409, { error: "اعمل اختبار الاتصال الأول وخليه ينجح لكل الوكلاء" });
        const b = JSON.parse(await readBody(req) || "{}");
        if (!b.prompt || !String(b.prompt).trim()) return send(res, 400, { error: "prompt فاضي" });
        const run = engine.createRun(String(b.prompt).trim());
        return send(res, 200, { id: run.id });
      }
      let m = url.pathname.match(/^\/api\/run\/(\w+)(?:\/(events|pause|resume|stop))?$/);
      if (m) {
        const run = engine.get(m[1]); if (!run) return send(res, 404, { error: "run not found" });
        if (m[2] === "events") { const after = +url.searchParams.get("after") || 0; return send(res, 200, { status: run.status, paused: run.paused, turns: run.turns, files: Object.keys(run.files), events: run.events.slice(after) }); }
        if (m[2]) { engine.control(run, m[2]); return send(res, 200, { ok: true }); }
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
  } catch (e) { send(res, 500, { error: String(e.message || e) }); }
}).listen(PORT, HOST, () => console.log(`Alpha Team شغال: http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`));

