const $ = s => document.querySelector(s);
const MAX_ROUNDS = 8, MAX_TURNS_PER_AGENT = 5;
let cfg, agents = {}, files = {}, inbox = {}, hist = {}, mem = {}, turns = {}, overrides = JSON.parse(localStorage.overrides || "{}"), running = false;

async function init() {
  cfg = await (await fetch("/api/config")).json();
  cfg.agents.forEach(a => { agents[a.id] = a; });
  renderRoster();
  const p = cfg.providers;
  $("#status").textContent = p.gemini ? `جاهز · مفاتيح چيمناي: ${p.gemini}${p.openrouter ? " · OpenRouter متصل" : ""}` : "⚠️ مفيش مفتاح چيمناي متضبط على السيرفر";
  const list = $("#modelList");
  cfg.agents.forEach(a => {
    const row = document.createElement("div"); row.className = "row";
    row.innerHTML = `<span>${a.emoji} ${a.name} · ${a.role}</span>`;
    const sel = document.createElement("select");
    [...new Set([a.model, ...cfg.models])].forEach(m => { const o = new Option(m, m); sel.add(o); });
    sel.value = overrides[a.id] || a.model;
    sel.onchange = () => { overrides[a.id] = sel.value; localStorage.overrides = JSON.stringify(overrides); };
    row.append(sel); list.append(row);
  });
}
function renderRoster() {
  $("#roster").innerHTML = cfg.agents.map(a => `<div class="ag" id="ag-${a.id}" style="--c:${a.color}"><div class="av" style="background:${a.color}33">${a.emoji}</div><div><b>${a.name}</b><small>${a.role}</small></div></div>`).join("");
}
function setWork(id, on, txt) {
  const el = $("#ag-" + id); if (!el) return;
  el.classList.toggle("work", on); el.querySelector("small").textContent = on ? (txt || "شغال…") : agents[id].role;
}
const esc = s => String(s).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
function post(html, cls = "") { const d = document.createElement("div"); d.className = cls; d.innerHTML = html; $("#feed").append(d); $("#feed").scrollTop = 1e9; }
function say(from, to, kind, text) {
  const a = agents[from];
  const toName = to === "user" ? "المستخدم" : to === "all" ? "الفريق" : (agents[to]?.name || to);
  post(`<div class="av" style="background:${a.color}33">${a.emoji}</div><div class="bub" style="--c:${a.color}"><div class="h"><b>${a.name}</b> ← ${esc(toName)} · ${esc(kind || "")}</div>${esc(text)}</div>`, "msg");
}
function filesBlock() {
  let out = "", total = 0;
  for (const [n, c] of Object.entries(files)) { const s = `--- FILE ${n} ---\n${c}\n`; if (total + s.length > 40000) { out += `--- FILE ${n} (omitted, ${c.length} chars) ---\n`; continue; } out += s; total += s.length; }
  return out || "(no files yet)";
}
async function runTurn(id, retry = 1) {
  const msgs = inbox[id].splice(0);
  turns[id] = (turns[id] || 0) + 1;
  const content = `NEW MESSAGES FOR YOU:\n${msgs.map(m => `[from ${m.from}${m.kind ? " / " + m.kind : ""}] ${m.text}`).join("\n")}\n\nCURRENT PROJECT FILES:\n${filesBlock()}\n\nRespond now with your JSON.`;
  hist[id] = hist[id] || [];
  const h = [...hist[id].slice(-6), { role: "user", text: content }];
  setWork(id, true, "بيفكر…");
  try {
    const r = await fetch("/api/turn", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: id, history: h, model: overrides[id], memory: mem[id] }) });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error);
    const res = j.result;
    hist[id].push({ role: "user", text: content.slice(0, 3000) }, { role: "model", text: JSON.stringify({ ...res, artifacts: (res.artifacts || []).map(a => ({ name: a.name, content: "(saved)" })) }) });
    if (res.thought) post(esc(`${agents[id].name}: ${res.thought}`), "thought");
    for (const a of res.artifacts || []) { if (a?.name && typeof a.content === "string") { files[a.name] = a.content; post(`📄 ${esc(a.name)} (${a.content.length} حرف) · ${agents[id].name}`, "file"); } }
    renderFiles();
    if (res.memory) (mem[id] = mem[id] || []).push(res.memory);
    for (const m of res.messages || []) {
      if (!m?.text) continue;
      const to = agents[m.to] || m.to === "user" || m.to === "all" ? m.to : "lead";
      say(id, to, m.kind, m.text);
      const targets = to === "all" ? Object.keys(agents).filter(x => x !== id) : to === "user" ? [] : [to];
      targets.forEach(t => { if (t !== id) (inbox[t] = inbox[t] || []).push({ from: id, kind: m.kind, text: m.text }); });
    }
  } catch (e) {
    if (retry > 0) { await new Promise(r => setTimeout(r, 2500)); inbox[id].unshift(...msgs); turns[id]--; return runTurn(id, retry - 1); }
    post(`${agents[id].name}: خطأ — ${esc(e.message)}`, "err");
  } finally { setWork(id, false); }
}
async function runTeam(prompt) {
  files = {}; inbox = {}; hist = {}; mem = {}; turns = {};
  Object.keys(agents).forEach(k => inbox[k] = []);
  post(`<div class="bub"><div class="h"><b>أنت</b></div>${esc(prompt)}</div>`, "msg user");
  inbox.lead.push({ from: "user", kind: "request", text: prompt + "\n\nPlan the work and assign steps to the specialists. The final product must be a working static web app in index.html, style.css, app.js." });
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const active = Object.keys(inbox).filter(k => inbox[k].length && (turns[k] || 0) < MAX_TURNS_PER_AGENT);
    if (!active.length) break;
    $("#status").textContent = `الجولة ${round}: ${active.map(k => agents[k].name).join("، ")}`;
    await Promise.all(active.map(k => runTurn(k)));
    renderPreview();
  }
  inbox.lead.push({ from: "system", kind: "final", text: "Time to wrap up. Write the final summary for the user (what was built, how to use it, what is missing). Address it to \"user\"." });
  await runTurn("lead");
  renderPreview();
  $("#status").textContent = "خلص. شوف المعاينة والملفات.";
}
function renderFiles() {
  $("#files").innerHTML = "";
  Object.keys(files).forEach(n => { const b = document.createElement("button"); b.textContent = n; b.onclick = () => { $("#fileView").textContent = files[n]; }; $("#files").append(b); });
}
function renderPreview() {
  let html = files["index.html"]; if (!html) return;
  html = html.replace(/<link[^>]+href=["']style\.css["'][^>]*>/i, () => `<style>${files["style.css"] || ""}</style>`)
             .replace(/<script[^>]+src=["']app\.js["'][^>]*><\/script>/i, () => `<script>${(files["app.js"] || "").replace(/<\/script>/gi, "<\\/script>")}<\/script>`);
  $("#frame").srcdoc = html;
}
$("#composer").onsubmit = async e => {
  e.preventDefault(); const p = $("#prompt").value.trim(); if (!p || running) return;
  running = true; $("#go").disabled = true; $("#prompt").value = "";
  try { await runTeam(p); } finally { running = false; $("#go").disabled = false; }
};
document.querySelectorAll(".tabs button").forEach(b => b.onclick = () => {
  document.querySelectorAll(".tabs button,.tab").forEach(x => x.classList.remove("on"));
  b.classList.add("on"); $("#tab-" + b.dataset.tab).classList.add("on");
});
$("#settingsBtn").onclick = () => $("#settings").showModal();
$("#closeSettings").onclick = () => $("#settings").close();
init();
