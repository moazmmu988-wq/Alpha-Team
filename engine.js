// Real message bus + agent scheduler. Every agent reply comes from an actual model call;
// nothing is simulated. All bus traffic is appended to data/runs/<id>/bus.jsonl.
const fs = require("fs"), path = require("path");

module.exports = function ({ AGENTS, loadCfg, callModel, extractJson, parseSpec, modelFor, explain, dataDir }) {
  const runs = new Map();
  const RUNS_DIR = path.join(dataDir, "runs"), MEM_DIR = path.join(dataDir, "memory");
  fs.mkdirSync(RUNS_DIR, { recursive: true }); fs.mkdirSync(MEM_DIR, { recursive: true });
  const byId = Object.fromEntries(AGENTS.map(a => [a.id, a]));
  const MAX_TURNS = 60, MAX_PER_AGENT = 10, ASK_TIMEOUT_MS = 180000;
  const BACKOFF = +(process.env.RETRY_BASE_MS || 3000); // retry backoff base; tests set it low

  const PROTOCOL = `
You are one member of a real team of AI agents. You can only act through tools. Teammates:
{{TEAM}}
(Also "user" = the human; only the Team Lead talks to the user.)

Reply with ONE JSON object only:
{
 "thought": "one short sentence on what you are doing (shown to the user)",
 "actions": [
   {"tool": "send_message", "to": "<agent id | all | user>", "kind": "handoff|answer|feedback|update", "text": "..."},
   {"tool": "ask", "to": "<agent id>", "text": "question"},
   {"tool": "write_file", "name": "index.html", "content": "COMPLETE file content"},
   {"tool": "finish", "summary": "final summary for the user"}
 ],
 "memory": "optional short private note to remember"
}
Tool rules:
- send_message delivers a real message to that teammate's inbox. They will read it on their next turn.
- ask sends a question and PAUSES you until that teammate answers (or 3 minutes pass). Use at most one ask per turn. Prefer send_message for information that does not block you.
- When a message in your inbox is a question, answer with send_message to the asker.
- write_file creates or fully replaces a file in the shared project. Files are static web files (index.html, style.css, app.js) plus docs (.md).
- finish is for the Team Lead only: ends the run and shows the summary to the user.
- Keep messages under 120 words. Write in the same language as the user's request; code stays English.
- Do not talk to yourself. If you have nothing more to do, return "actions": [].
- Never output anything outside the JSON object.`;
  const system = a => `${a.prompt}\n${PROTOCOL.replace("{{TEAM}}", AGENTS.map(x => `- ${x.id}: ${x.name}, ${x.role}`).join("\n"))}`;

  function memFile(id) { return path.join(MEM_DIR, id + ".json"); }
  function loadMem(id) { try { return JSON.parse(fs.readFileSync(memFile(id), "utf8")); } catch { return []; } }

  function emit(run, ev) {
    ev.n = run.events.length; ev.ts = Date.now();
    run.events.push(ev);
    try { fs.appendFileSync(path.join(RUNS_DIR, run.id, "bus.jsonl"), JSON.stringify(ev) + "\n"); } catch {}
    return ev;
  }
  function post(run, from, to, kind, text, extra = {}) {
    const ev = emit(run, { type: "message", id: "m" + run.events.length, from, to, kind, text, ...extra });
    const targets = to === "all" ? AGENTS.map(a => a.id).filter(x => x !== from) : (byId[to] ? [to] : []);
    targets.forEach(t => { if (t !== from) run.inbox[t].push(ev); });
    return ev;
  }

  function createRun(prompt) {
    const id = "r" + Date.now().toString(36);
    fs.mkdirSync(path.join(RUNS_DIR, id, "files"), { recursive: true });
    const run = {
      id, prompt, status: "running", started: Date.now(), events: [], files: {}, turns: 0, agentTurns: {}, finalAsked: false,
      inbox: {}, busy: {}, waiting: {}, pending: [], hist: {}, mem: {}, active: 0, queue: [], paused: false, finalSummary: ""
    };
    AGENTS.forEach(a => { run.inbox[a.id] = []; run.busy[a.id] = false; run.hist[a.id] = []; run.mem[a.id] = loadMem(a.id); run.agentTurns[a.id] = 0; });
    runs.set(id, run);
    emit(run, { type: "status", text: "run started" });
    post(run, "user", "lead", "request", prompt + "\n\nPlan the work, assign steps to specialists with send_message, collect their answers, and call finish when the product (index.html, style.css, app.js) is done.");
    saveState(run);
    setImmediate(() => pump(run));
    return run;
  }

  async function withSlot(run, fn) {
    if (run.maxConc == null) run.maxConc = Math.max(1, loadCfg().concurrency || 3);
    const max = run.maxConc;
    while (run.active >= max) await new Promise(r => run.queue.push(r));
    run.active++;
    try { return await fn(); } finally { run.active--; const n = run.queue.shift(); if (n) n(); }
  }

  function deliverable(run, id) {
    const w = run.waiting[id];
    if (w) {
      const i = run.inbox[id].findIndex(m => m.from === w.on);
      if (i >= 0) { delete run.waiting[id]; return run.inbox[id].splice(0); }
      if (Date.now() - w.since > ASK_TIMEOUT_MS) { delete run.waiting[id]; run.pending = run.pending.filter(p => p.id !== w.msgId); return [{ id: "sys", from: "system", kind: "timeout", text: `${byId[w.on].name} did not answer your question in time.` }, ...run.inbox[id].splice(0)]; }
      return null;
    }
    return run.inbox[id].length ? run.inbox[id].splice(0) : null;
  }

  function pump(run) {
    if (run.status !== "running" || run.paused) return;
    let launched = false;
    for (const a of AGENTS) {
      if (run.busy[a.id]) continue;
      if (run.turns >= MAX_TURNS || run.agentTurns[a.id] >= MAX_PER_AGENT) { if (run.inbox[a.id].length && a.id !== "lead") { run.inbox[a.id].length = 0; } continue; }
      const msgs = deliverable(run, a.id);
      if (!msgs) continue;
      run.busy[a.id] = true; launched = true;
      runTurn(run, a, msgs).catch(err => { emit(run, { type: "error", agent: a.id, text: `${a.name}: خطأ داخلي: ${err.message}` }); }).finally(() => { run.busy[a.id] = false; saveState(run); pump(run); });
    }
    if (launched) return;
    const anyBusy = Object.values(run.busy).some(Boolean);
    if (anyBusy) return;
    // idle: release stuck askers, then ask lead to wrap up once
    const stuck = Object.keys(run.waiting);
    if (stuck.length) {
      stuck.forEach(id => { const w = run.waiting[id]; delete run.waiting[id]; run.inbox[id].push({ id: "sys", from: "system", kind: "no-reply", text: `${byId[w.on].name} finished without answering your question.` }); });
      return pump(run);
    }
    if (!run.finalAsked) {
      run.finalAsked = true;
      run.agentTurns.lead = Math.min(run.agentTurns.lead, MAX_PER_AGENT - 2);
      run.inbox.lead.push({ id: "sys", from: "system", kind: "final", text: "The team is idle. Review the files and call finish with the summary for the user (what was built, how to use it, what is missing)." });
      return pump(run);
    }
    finish(run, run.finalSummary ? "done" : "done", run.finalSummary);
  }

  function finish(run, status, summary) {
    if (run.status !== "running") return;
    run.status = status;
    emit(run, { type: "status", text: "run " + status });
    saveState(run);
  }

  function filesBlock(run, limit = 40000, per = Infinity) {
    let out = "", total = 0;
    for (const [n, c0] of Object.entries(run.files)) { const c = c0.length > per ? c0.slice(0, per) + "\n...(trimmed)" : c0; const s = `--- FILE ${n} ---\n${c}\n`; if (total + s.length > limit) { out += `--- FILE ${n} (omitted, ${c0.length} chars) ---\n`; continue; } out += s; total += s.length; }
    return out || "(no files yet)";
  }

  const AR_ERR = ["", "", ""];
  async function runTurn(run, agent, msgs) {
    run.turns++; run.agentTurns[agent.id]++;
    const lines = msgs.map(m => `[${m.id} from ${m.from}${m.kind ? " / " + m.kind : ""}${m.expectsReply ? " / REPLY REQUIRED" : ""}] ${m.text}`).join("\n");
    const mk = compact => `INBOX:\n${lines}\n\nPROJECT FILES:\n${compact ? filesBlock(run, 9000, 1500) : filesBlock(run)}\n\nRespond now with your JSON.${compact ? " Keep it SHORT: at most 1500 words in total." : ""}`;
    const content = mk(false);
    const idx = AGENTS.indexOf(agent);
    emit(run, { type: "work", agent: agent.id, text: "thinking" });
    const MAXTRY = 5;
    let res, lastErr, tries = 0;
    for (let attempt = 0; attempt < MAXTRY; attempt++) {
      tries = attempt + 1;
      const shrink = attempt >= 2 && lastErr && (lastErr.status === 502 || lastErr.reason);
      const h = shrink ? [{ role: "user", text: mk(true) }] : [...run.hist[agent.id].slice(-6), { role: "user", text: content }];
      const jsonMode = !(attempt >= 1 && lastErr && lastErr.status === 502); // retry without JSON mode if Google returned an empty/malformed reply
      try {
        const sys = system(agent) + (run.mem[agent.id].length ? "\n\nYour private memory notes:\n" + run.mem[agent.id].slice(-12).map(m => "- " + m).join("\n") : "");
        const text = await withSlot(run, () => callModel(loadCfg(), modelFor(loadCfg(), agent.id), sys, h, idx + attempt, jsonMode));
        res = extractJson(text); break;
      } catch (e) {
        lastErr = e;
        if (![429, 500, 502, 503].includes(e.status)) break;
        if (attempt === MAXTRY - 1) break;
        let wait = BACKOFF * (attempt + 1);
        if (e.status === 429) {
          run.maxConc = Math.max(1, (run.maxConc ?? 3) - 1);
          wait = Math.min(75, (e.retry || 20) + 1) * 1000;
          emit(run, { type: "status", text: `${agent.name}: حد الدقيقة (429)، هيشتغل تاني بعد ${Math.ceil(wait / 1000)} ثانية (التوازي بقى ${run.maxConc})` });
        } else {
          emit(run, { type: "status", text: `${agent.name}: ${explain(e)}. محاولة ${attempt + 2} من ${MAXTRY} بعد ${Math.ceil(wait / 1000)} ثانية${attempt + 1 >= 2 ? " (برومبت أصغر)" : ""}` });
        }
        await new Promise(r => setTimeout(r, wait));
      }
    }
    emit(run, { type: "work", agent: agent.id, text: "idle" });
    if (!res) {
      const why = `${agent.name} (${agent.role}) فشل بعد ${tries} محاولات: ${explain(lastErr)}`;
      global.alphaLog && global.alphaLog(`run ${run.id} ${why}`.slice(0, 300));
      emit(run, { type: "error", agent: agent.id, text: why, status: lastErr.status });
      if (agent.id === "lead") {
        // Do not kill the run: put the lead's inbox back and wait for "كمّل من مكانه".
        run.inbox.lead.unshift(...msgs); run.turns--; run.agentTurns.lead--;
        run.status = "stalled"; run.stalled = { agent: "lead", reason: why };
        emit(run, { type: "status", text: "الـ run واقف بعد فشل القائد. الحالة اتحفظت، دوس «كمّل من مكانه»." });
        saveState(run); return;
      }
      emit(run, { type: "message", from: "system", to: "lead", kind: "error", text: `⚠️ ${agent.name} (${agent.role}) فشل بعد ${tries} محاولات: ${explain(lastErr)}. شغله ما اتعملش — القائد هيكمّل أو يعيد التوزيع.` });
      run.inbox.lead.push({ id: "sys", from: "system", kind: "error", text: `${agent.name}'s model call failed after ${tries} tries (${explain(lastErr)}). Their work was NOT done; reassign or continue without it.` });
      saveState(run); return;
    }
    run.hist[agent.id].push({ role: "user", text: content.slice(0, 3000) }, { role: "model", text: JSON.stringify(res).slice(0, 3000) });
    if (res.thought) emit(run, { type: "thought", agent: agent.id, text: String(res.thought) });
    if (res.memory) { run.mem[agent.id].push(String(res.memory)); try { fs.writeFileSync(memFile(agent.id), JSON.stringify(run.mem[agent.id].slice(-50))); } catch {} }
    let asked = false;
    const actions = Array.isArray(res.actions) ? res.actions : [];
    // legacy-shaped replies (messages/artifacts) are mapped onto the same tools
    (Array.isArray(res.messages) ? res.messages : []).forEach(m => actions.push({ tool: "send_message", ...m }));
    (Array.isArray(res.artifacts) ? res.artifacts : []).forEach(a => actions.push({ tool: "write_file", ...a }));
    for (const a of actions) {
      if (!a || typeof a !== "object") continue;
      if (a.tool === "write_file" && a.name && typeof a.content === "string") {
        const name = path.basename(String(a.name)).replace(/[^\w.\-]/g, "_");
        run.files[name] = a.content;
        try { fs.writeFileSync(path.join(RUNS_DIR, run.id, "files", name), a.content); } catch {}
        emit(run, { type: "file", agent: agent.id, name, size: a.content.length });
      } else if ((a.tool === "send_message" || a.tool === "ask") && a.text) {
        let to = String(a.to || "lead");
        if (to !== "all" && to !== "user" && !byId[to]) to = "lead";
        if (to === "user" && agent.id !== "lead") to = "lead";
        if (to === agent.id) continue;
        const isAsk = a.tool === "ask" && byId[to] && !asked;
        const pend = run.pending.find(p => p.from === to && p.to === agent.id);
        const ev = post(run, agent.id, to, isAsk ? "question" : (a.kind || "update"), String(a.text),
          { ...(isAsk ? { expectsReply: true } : {}), ...(pend && !isAsk ? { replyTo: pend.id } : {}) });
        if (pend && !isAsk) run.pending = run.pending.filter(p => p !== pend);
        if (isAsk) { asked = true; run.pending.push({ id: ev.id, from: agent.id, to }); run.waiting[agent.id] = { on: to, msgId: ev.id, since: Date.now() }; }
      } else if (a.tool === "finish" && agent.id === "lead") {
        run.finalSummary = String(a.summary || "");
        post(run, "lead", "user", "final", run.finalSummary);
        finish(run, "done", run.finalSummary);
        return;
      }
    }
  }

  function saveState(run) {
    try {
      const { id, prompt, status, started, files, turns, agentTurns, finalAsked, inbox, waiting, pending, hist, paused, finalSummary, maxConc, stalled } = run;
      fs.writeFileSync(path.join(RUNS_DIR, run.id, "state.json"), JSON.stringify({ id, prompt, status, started, files, turns, agentTurns, finalAsked, inbox, waiting, pending, hist, paused, finalSummary, maxConc, stalled }));
    } catch {}
  }
  // On server start, reload saved runs; a run that was running when the server stopped becomes "stalled" and can be continued.
  function loadRuns() {
    for (const id of fs.existsSync(RUNS_DIR) ? fs.readdirSync(RUNS_DIR) : []) {
      try {
        const st = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, id, "state.json"), "utf8"));
        const events = fs.existsSync(path.join(RUNS_DIR, id, "bus.jsonl")) ? fs.readFileSync(path.join(RUNS_DIR, id, "bus.jsonl"), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
        const run = { ...st, events, busy: {}, active: 0, queue: [] };
        AGENTS.forEach(a => { run.busy[a.id] = false; run.inbox[a.id] ||= []; run.hist[a.id] ||= []; run.agentTurns[a.id] ||= 0; run.mem = run.mem || {}; run.mem[a.id] = loadMem(a.id); });
        if (run.status === "running") { run.status = "stalled"; run.stalled = { agent: "-", reason: "السيرفر اتقفل أثناء الشغل" }; }
        events.filter(ev => ev.type === "work").forEach(() => {});
        runs.set(id, run);
      } catch {}
    }
  }
  loadRuns();
  const get = id => runs.get(id);
  const control = (run, what) => {
    if (what === "pause") { run.paused = true; emit(run, { type: "status", text: "paused" }); }
    if (what === "resume") { run.paused = false; emit(run, { type: "status", text: "resumed" }); pump(run); }
    if (what === "continue" && (run.status === "stalled" || run.status === "failed")) { run.status = "running"; run.stalled = null; run.paused = false; emit(run, { type: "status", text: "كمّلنا من نفس النقطة" }); pump(run); }
    if (what === "stop") { run.status = "stopped"; emit(run, { type: "status", text: "run stopped" }); saveState(run); }
    if (what === "pause" || what === "resume") saveState(run);
  };
  return { createRun, get, control, latest: () => [...runs.values()].sort((a, b) => b.started - a.started)[0] || null, list: () => [...runs.values()].map(r => ({ id: r.id, status: r.status, prompt: r.prompt.slice(0, 80) })) };
};
