const $ = s => document.querySelector(s);
const H = { "content-type": "application/json", "x-alpha": "1" };
const api = async (p, body) => {
  try {
    const r = await fetch(p, body === undefined ? {} : { method: "POST", headers: H, body: JSON.stringify(body) });
    const txt = await r.text(); let j;
    try { j = JSON.parse(txt); } catch { j = { error: `رد غير مفهوم من السيرفر (HTTP ${r.status}): ${txt.slice(0, 120)}` }; }
    if (!r.ok && !j.error) j.error = `HTTP ${r.status}`;
    if (!r.ok) j.httpStatus = r.status;
    return j;
  } catch (e) { return { error: `مفيش اتصال بالسيرفر (${e.message}). تأكد إن node server.js شغال في تيرمكس.`, httpStatus: 0 }; }
};
function toast(msg, withSettings) {
  const t = $("#toast"); t.hidden = false;
  t.innerHTML = `<span dir="auto">${esc(msg)}</span>` + (withSettings ? '<button id="toastGo">افتح الإعدادات</button>' : '') + '<button id="toastX" class="ghost">×</button>';
  $("#toastX").onclick = () => t.hidden = true;
  if (withSettings) $("#toastGo").onclick = () => { t.hidden = true; openSettings(); };
}
let cfg, agents = {}, runId = null, after = 0, poll = null, tested = false;
const esc = s => String(s ?? "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const nm = id => id === "user" ? "المستخدم" : id === "all" ? "الفريق كله" : id === "system" ? "النظام" : (agents[id]?.name || id);
const hhmm = ts => new Date(ts).toLocaleTimeString("en-GB", { hour12: false }); // 24h Latin digits: no "م" fragment
const tmSpan = ts => `<span class="tm" dir="ltr">${hhmm(ts)}</span>`;
const bd = s => `<bdi>${esc(s)}</bdi>`;

async function loadCfg() {
  cfg = await api("/api/config");
  if (cfg.error) { post(`❌ ${esc(cfg.error)}`, "err"); toast(cfg.error, false); return; }
  cfg.agents.forEach(a => agents[a.id] = a);
  $("#roster").innerHTML = cfg.agents.map(a => `<div class="ag" id="ag-${a.id}" style="--c:${a.color}"><div class="av" style="background:${a.color}33">${a.emoji}</div><div><b>${a.name}</b><small>${a.role}</small></div></div>`).join("");
  tested = (await api("/api/state")).tested;
  updateStatus();
}
function updateStatus() {
  const n = cfg.geminiKeys.length;
  $("#status").textContent = tested ? "✅ الاتصال اتختبر ونجح لكل الوكلاء" : (n || cfg.openrouterSet ? "⚠️ لازم تعمل اختبار الاتصال (الإعدادات ← حفظ + اختبار)" : "⚠️ ضيف مفتاح چيمناي من الإعدادات الأول");
  // start button stays enabled on purpose: a blocked start must explain itself, never fail silently
}
function buildSettings() {
  $("#savedKeys").innerHTML = cfg.geminiKeys.map((k, i) => `<label class="row"><span dir="ltr">${i + 1}. ${esc(k)}</span><span><input type="checkbox" class="keep" value="${i + 1}" checked style="width:auto"> إبقاء</span></label>`).join("") || '<div class="hint">مفيش مفاتيح محفوظة</div>';
  $("#orSaved").textContent = cfg.openrouterSet ? `محفوظ: ${cfg.openrouterMasked} (سيبه فاضي عشان يفضل زي ما هو)` : "";
  const all = [...new Set([...cfg.modelChoices, ...(window.liveModels || [])])];
  $("#defModel").innerHTML = [...new Set([cfg.defaultModel, ...all])].map(m => `<option>${m}</option>`).join(""); $("#defModel").value = cfg.defaultModel;
  $("#modelList").innerHTML = "";
  cfg.agents.forEach(a => {
    const row = document.createElement("div"); row.className = "row"; row.innerHTML = `<span>${a.emoji} ${a.name}</span>`;
    const sel = document.createElement("select"); sel.dataset.agent = a.id;
    [...new Set([a.model, ...all])].forEach(m => sel.add(new Option(m, m))); sel.value = a.model;
    const inp = document.createElement("input"); inp.placeholder = "أو اكتب موديل: gemini:... أو openrouter:..."; inp.dataset.custom = a.id; inp.dir = "ltr"; inp.style.maxWidth = "200px";
    row.append(sel); $("#modelList").append(row); $("#modelList").append(inp);
  });
}
async function save() {
  const keep = [...document.querySelectorAll(".keep")].filter(x => x.checked).map(x => +x.value);
  const addKeys = $("#newKeys").value.split(/\s+/).filter(Boolean);
  const models = {};
  document.querySelectorAll("#modelList select").forEach(s => { const c = document.querySelector(`[data-custom="${s.dataset.agent}"]`).value.trim(); models[s.dataset.agent] = c || s.value; });
  const body = { keepKeys: keep, addKeys, defaultModel: $("#defModel").value, models };
  if ($("#orKey").value.trim()) body.openrouterKey = $("#orKey").value.trim();
  const sv = await api("/api/config", body); cfg = { ...cfg, ...sv }; window.lastFix = sv; cfg.agents.forEach(a => agents[a.id] = a);
  $("#newKeys").value = ""; $("#orKey").value = ""; tested = false; buildSettings(); updateStatus();
}
async function test() {
  await save();
  $("#testOut").innerHTML = '<div class="hint">بيختبر… (كل مفتاح وكل وكيل بطلب حقيقي)</div>';
  const t = await api("/api/test", {});
  let h = "";
  if (!t.keys.length) h += '<div class="t bad">❌ مفيش مفتاح چيمناي متسجل</div>';
  t.keys.forEach(k => h += `<div class="t ${k.ok ? "ok" : "bad"}">${k.warn ? "⏳" : k.ok ? "✅" : "❌"} مفتاح چيمناي #${k.index} <span dir="ltr">${esc(k.key)}</span> · موديل الاختبار: <span dir="ltr">${esc(k.model || "")}</span> — <span dir="auto">${esc(k.message)}</span></div>`);
  if (t.openrouter) h += `<div class="t ${t.openrouter.ok ? "ok" : "bad"}">${t.openrouter.ok ? "✅" : "❌"} OpenRouter — <span dir="auto">${esc(t.openrouter.message)}</span></div>`;
  t.agents.forEach(a => h += `<div class="t ${a.ok ? "ok" : "bad"}">${a.warn ? "⏳" : a.ok ? "✅" : "❌"} ${bd(a.name)} (${bd(a.role)}) · <bdi dir="ltr">${esc(a.model)}</bdi> — <span dir="auto">${esc(a.message)}</span></div>`);
  const bad = t.agents.filter(a => !a.ok), lim = t.agents.filter(a => a.warn);
  if (t.fixed?.length || t.notes?.length) h = `<div class="banner ok">${t.fixed?.length ? `⚠️ ${t.fixed.length} وكلاء اتصحح موديلهم (${t.fixed.map(f => f.name).join("، ")}). ` : ""}${(t.notes || []).map(esc).join(" · ")}</div>` + h;
  h = (t.allOk ? `<div class="banner ok">الفريق جاهز: ${t.agents.length - lim.length} وكيل ردوا بطلب حقيقي${lim.length ? ` و${lim.length} موديلهم موجود بس واصل حد الدقيقة (هيشتغلوا تاني لوحدهم)` : ""}. تقدر تبدأ.</div>` : `<div class="banner bad">الفريق مش جاهز. مش شغالين: ${bad.map(a => a.name).join("، ")}.</div>`) + h;
  $("#testOut").innerHTML = h; tested = !!t.allOk; updateStatus();
}
function post(html, cls = "") { const d = document.createElement("div"); d.className = cls; d.innerHTML = html; $("#feed").append(d); $("#feed").scrollTop = 1e9; }
function render(ev) {
  const a = agents[ev.from || ev.agent];
  if (ev.type === "message") {
    const c = a ? a.color : "#8b91a3", em = a ? a.emoji : "👤";
    const tags = (ev.kind || "") + (ev.replyTo ? " · رد على " + ev.replyTo : "");
    post(`<div class="av" style="background:${c}33">${em}</div><div class="bub" style="--c:${c}"><div class="h"><span class="who"><b>${bd(nm(ev.from))}</b> ← ${bd(nm(ev.to))}</span><span class="kind" dir="auto">${esc(tags)}</span>${tmSpan(ev.ts)}</div><div class="txt" dir="auto">${esc(ev.text)}</div>${ev.expectsReply ? '<div class="q">⏳ مستني رد</div>' : ""}</div>`, "msg" + (ev.from === "user" ? " user" : ""));
  } else if (ev.type === "thought") post(`${bd(nm(ev.agent))}: <span dir="auto">${esc(ev.text)}</span>`, "thought");
  else if (ev.type === "file") post(`📄 <bdi dir="ltr">${esc(ev.name)}</bdi> (${ev.size} حرف) · ${bd(nm(ev.agent))}`, "file");
  else if (ev.type === "error") post(`❌ <span dir="auto">${esc(ev.text)}</span>`, "err");
  else if (ev.type === "work") { const el = $("#ag-" + ev.agent); if (el) { const on = ev.text === "thinking"; el.classList.toggle("work", on); el.querySelector("small").textContent = on ? "بيفكر…" : agents[ev.agent].role; } }
  else if (ev.type === "status") post(`<span dir="auto">${esc(ev.text)}</span> · ${tmSpan(ev.ts)}`, "sys");
}
let lastFiles = "";
async function tick() {
  const r = await api(`/api/run/${runId}/events?after=${after}`);
  if (r.error) { if (!tick.shown) { tick.shown = true; post(`❌ مشكلة في متابعة الفريق: ${esc(r.error)}`, "err"); } return; }
  tick.shown = false;
  r.events.forEach(render); after += r.events.length;
  if (r.files.join() !== lastFiles) { lastFiles = r.files.join(); renderFiles(r.files); if (r.files.includes("index.html")) { $("#frame").src = previewUrl(); } }
  $("#pauseBtn").textContent = r.paused ? "▶ كمّل" : "⏸ وقف";
  const canContinue = r.status === "stalled" || r.status === "failed";
  $("#contBtn").hidden = !canContinue;
  $("#status").textContent = `${statusAr(r.status, r.paused)} · أدوار: ${r.turns}`;
  if (r.status !== "running") { clearInterval(poll); poll = null; $("#pauseBtn").hidden = $("#stopBtn").hidden = true; if (r.files.includes("index.html")) $("#frame").src = previewUrl() + "?t=" + Date.now(); }
}
const statusAr = (s, p) => p ? "موقوف مؤقتاً" : ({ running: "الفريق شغال", done: "خلص", failed: "فشل (شوف الخطأ فوق)", stalled: "واقف — الحالة محفوظة", stopped: "اتوقف" }[s] || s);
// Preview is served from "localhost" when the UI is on 127.0.0.1 (and vice versa) so generated code runs in a different origin from the settings API.
function previewUrl() { const alt = location.hostname === "127.0.0.1" ? "localhost" : "127.0.0.1"; return `${location.protocol}//${alt}:${location.port}/preview/${runId}/index.html`; }
function renderFiles(list) {
  $("#files").innerHTML = ""; list.forEach(n => { const b = document.createElement("button"); b.textContent = n; b.dir = "ltr"; b.onclick = async () => { $("#fileView").textContent = await (await fetch(`/preview/${runId}/${n}`)).text(); }; $("#files").append(b); });
}
$("#composer").onsubmit = async e => {
  e.preventDefault(); const p = $("#prompt").value.trim(); if (!p) return;
  const r = await api("/api/run", { prompt: p });
  if (r.error) {
    const blocked = r.httpStatus === 409;
    const msg = blocked ? "مش هينفع تبدأ قبل ما اختبار الاتصال ينجح لكل الوكلاء." : "فشل بدء الفريق: " + r.error;
    post(`❌ <span dir="auto">${esc(msg)}</span>`, "err"); toast(msg, blocked); return;
  }
  $("#prompt").value = ""; $("#feed").innerHTML = ""; after = 0; lastFiles = ""; runId = r.id;
  $("#pauseBtn").hidden = $("#stopBtn").hidden = false; $("#contBtn").hidden = true;
  poll = setInterval(tick, 1000); tick();
};
$("#pauseBtn").onclick = async () => { const paused = $("#pauseBtn").textContent.includes("كمّل"); await api(`/api/run/${runId}/${paused ? "resume" : "pause"}`, {}); };
$("#stopBtn").onclick = () => api(`/api/run/${runId}/stop`, {});
$("#contBtn").onclick = async () => {
  if (!runId) return;
  $("#contBtn").disabled = true;
  const r = await api(`/api/run/${runId}/continue`, {});
  $("#contBtn").disabled = false;
  if (r.error) { post(`❌ <span dir="auto">${esc(r.error)}</span>`, "err"); return; }
  $("#contBtn").hidden = true; $("#pauseBtn").hidden = $("#stopBtn").hidden = false;
  if (!poll) poll = setInterval(tick, 1000); tick();
};
// After a reload (or a server restart) show the last saved run so it can be continued.
async function restoreLastRun() {
  if (location.hash.startsWith("#settings")) return;
  const s = await api("/api/state"); const l = s.latest; if (!l || !l.id) return;
  runId = l.id; after = 0; lastFiles = ""; $("#feed").innerHTML = "";
  await tick();
  if (l.status === "running") { $("#pauseBtn").hidden = $("#stopBtn").hidden = false; if (!poll) poll = setInterval(tick, 1000); }
  else if (l.status === "stalled" || l.status === "failed") {
    post(`<span dir="auto">الـ run <bdi dir="ltr">${esc(l.id)}</bdi> واقف (${statusAr(l.status)})${l.stalled?.reason ? " — " + esc(l.stalled.reason) : ""}. الشغل اللي خلص محفوظ، دوس «كمّل من مكانه».</span>`, "sys");
  }
}
document.querySelectorAll(".tabs button").forEach(b => b.onclick = () => { document.querySelectorAll(".tabs button,.tab").forEach(x => x.classList.remove("on")); b.classList.add("on"); $("#tab-" + b.dataset.tab).classList.add("on"); });
function openSettings() { buildSettings(); $("#settings").showModal(); }
$("#settingsBtn").onclick = openSettings;
async function loadBuild() { const s = await api("/api/state"); const el = $("#buildLbl"); if (el && s.build) el.textContent = s.build; }
loadBuild();
$("#updBtn").onclick = async () => {
  const out = $("#updOut"); out.textContent = "بيتحقق…";
  const v = await api("/api/version");
  if (v.error) { out.textContent = v.error; return; }
  out.textContent = v.upToDate ? `انت على آخر إصدار (${v.build}).` : `في تحديث على GitHub (${String(v.remote).slice(0, 7)}). اعمل git pull وأعد تشغيل السيرفر.`;
};
$("#status").onclick = openSettings;
$("#status").onkeydown = e => { if (e.key === "Enter") openSettings(); };
async function showLogs() { const r = await api("/api/logs?n=50"); $("#logOut").textContent = r.error ? r.error : (r.lines.join("\n") || "(فاضي)"); $("#logs").showModal(); }
$("#logsBtn").onclick = showLogs; $("#logRefresh").onclick = showLogs; $("#logClose").onclick = () => $("#logs").close();
$("#closeSettings").onclick = () => $("#settings").close();
$("#saveBtn").onclick = async () => { await save(); const f = window.lastFix || {}; $("#testOut").innerHTML = (f.fixed?.length ? `<div class="banner ok">⚠️ ${f.fixed.length} وكلاء اتصحح موديلهم (${f.fixed.map(x => x.name).join("، ")})</div>` : "") + (f.notes?.length ? `<div class="banner ok">${f.notes.map(esc).join(" · ")}</div>` : "") + '<div class="banner bad">اتحفظ. لسه لازم تختبر الاتصال قبل ما تبدأ.</div>'; };
$("#testBtn").onclick = test;
$("#modelsBtn").onclick = async () => {
  $("#modelsOut").textContent = "بيجيب القائمة من جوجل…";
  const m = await api("/api/models"); window.liveModels = [...m.gemini, ...m.openrouter];
  const fixed = m.fixed || []; cfg = { ...cfg, ...(await api("/api/config")) }; tested = false; updateStatus();
  const keepOr = $("#orKey").value, keepNew = $("#newKeys").value; buildSettings(); $("#orKey").value = keepOr; $("#newKeys").value = keepNew;
  $("#modelsOut").textContent = `اتجابت ${m.gemini.length} موديل چيمناي و${m.openrouter.length} من OpenRouter.` + (fixed.length ? ` ⚠️ ${fixed.length} وكلاء اتصحح موديلهم (${fixed.map(f => f.name).join("، ")}) لأن الموديل القديم مش موجود عند جوجل.` : " كل موديلات الوكلاء موجودة.") + (m.errors.length ? " أخطاء: " + m.errors.join(" | ") : "");
};
$("#applyDefaultBtn").onclick = async () => {
  cfg = { ...cfg, ...(await api("/api/config", { models: {}, defaultModel: $("#defModel").value })) }; tested = false; updateStatus();
  const keepOr = $("#orKey").value, keepNew = $("#newKeys").value; buildSettings(); $("#orKey").value = keepOr; $("#newKeys").value = keepNew;
  $("#modelsOut").textContent = "اتطبق الموديل الافتراضي على كل الوكلاء: " + cfg.defaultModel + ". اضغط حفظ + اختبار.";
};
loadCfg().then(restoreLastRun);
// deep links: /#settings opens the settings screen, /#settings-test also runs the connection test
if (location.hash.startsWith("#settings")) loadCfg().then(() => { buildSettings(); $("#settings").showModal(); if (location.hash === "#settings-test") test(); });
