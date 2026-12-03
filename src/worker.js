import { AGENTS } from "./agents.js";

const DEFAULT_MODEL = "gemini:gemini-2.5-flash";
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

function geminiKeys(env) {
  return [env.GEMINI_KEYS, env.GEMINI_API_KEY].filter(Boolean).join(",").split(",").map(s => s.trim()).filter(Boolean);
}

function modelFor(env, agentId, override) {
  if (override) return override;
  let map = {};
  try { map = JSON.parse(env.MODEL_MAP || "{}"); } catch {}
  return map[agentId] || env.DEFAULT_MODEL || DEFAULT_MODEL;
}

async function callGemini(env, model, system, history, agentIdx) {
  const keys = geminiKeys(env);
  if (!keys.length) throw new Error("No Gemini key configured on the server");
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: history.map(m => ({ role: m.role === "model" ? "model" : "user", parts: [{ text: m.text }] })),
    generationConfig: { responseMimeType: "application/json", temperature: 0.7, maxOutputTokens: 16000 }
  };
  let lastErr = "";
  for (let i = 0; i < keys.length * 2; i++) {
    const key = keys[(agentIdx + i) % keys.length];
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const t = j.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
      if (t) return t;
      lastErr = "empty response: " + (j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason || "unknown");
      continue;
    }
    lastErr = `Gemini ${r.status}: ${j.error?.message || ""}`;
    if (![429, 500, 503].includes(r.status)) break; // try next key only for quota/overload
  }
  throw new Error(lastErr);
}

async function callOpenRouter(env, model, system, history) {
  if (!env.OPENROUTER_API_KEY) throw new Error("No OpenRouter key configured on the server");
  const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.OPENROUTER_API_KEY}`, "X-Title": "Alpha Team" },
    body: JSON.stringify({
      model, response_format: { type: "json_object" }, max_tokens: 12000,
      messages: [{ role: "system", content: system }, ...history.map(m => ({ role: m.role === "model" ? "assistant" : "user", content: m.text }))]
    })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`OpenRouter ${r.status}: ${j.error?.message || ""}`);
  return j.choices?.[0]?.message?.content || "";
}

const PROTOCOL = `
You work inside a team of AI specialists building a product for a user. Teammates:
{{TEAM}}
Reply with ONE JSON object only, exactly this shape:
{
 "thought": "one short sentence on what you are doing (shown to the user)",
 "messages": [ {"to": "<agent id | all | user>", "kind": "question|answer|feedback|handoff|update", "text": "message"} ],
 "artifacts": [ {"name": "index.html", "content": "full file content"} ],
 "memory": "optional short note you want to remember later",
 "done": false
}
Rules:
- Talk to teammates through "messages" using their ids. Ask when you need something, answer when asked, correct teammates when you see a mistake.
- Keep messages short (under 120 words). Only the Team Lead may address "user".
- "artifacts" are files you create or fully replace. Always give complete file contents. Leave [] if none.
- Set "done": true only when your part is finished and nobody is waiting on you.
- Write in the same language as the user's request (messages and product text). Code stays in English.
- Never include text outside the JSON object.`;

function systemFor(agent) {
  const team = AGENTS.map(a => `- ${a.id}: ${a.name}, ${a.role}`).join("\n");
  return `${agent.prompt}\n${PROTOCOL.replace("{{TEAM}}", team)}`;
}

function extractJson(t) {
  t = t.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  return { thought: "", messages: [{ to: "lead", kind: "update", text: t.slice(0, 600) }], artifacts: [], done: false };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/config") {
      return json({
        agents: AGENTS.map(({ id, name, role, emoji, color }) => ({ id, name, role, emoji, color, model: modelFor(env, id) })),
        providers: { gemini: geminiKeys(env).length, openrouter: !!env.OPENROUTER_API_KEY },
        models: ["gemini:gemini-2.5-flash", "gemini:gemini-2.5-pro", "gemini:gemini-2.0-flash",
                 "openrouter:anthropic/claude-sonnet-4.5", "openrouter:openai/gpt-5", "openrouter:google/gemini-2.5-pro", "openrouter:deepseek/deepseek-chat-v3.1"]
      });
    }
    if (url.pathname === "/api/turn" && req.method === "POST") {
      try {
        const { agent: agentId, history, model: override, memory } = await req.json();
        const idx = AGENTS.findIndex(a => a.id === agentId);
        if (idx < 0) return json({ error: "unknown agent" }, 400);
        const agent = AGENTS[idx];
        let system = systemFor(agent);
        if (memory?.length) system += "\n\nYour private memory notes:\n" + memory.slice(-12).map(m => "- " + m).join("\n");
        const spec = modelFor(env, agentId, override);
        const [provider, ...rest] = spec.includes(":") ? spec.split(":") : ["gemini", spec];
        const model = rest.join(":");
        const text = provider === "openrouter"
          ? await callOpenRouter(env, model, system, history)
          : await callGemini(env, model, system, history, idx);
        return json({ ok: true, model: spec, result: extractJson(text) });
      } catch (e) {
        return json({ ok: false, error: String(e.message || e) }, 502);
      }
    }
    return new Response("Not found", { status: 404 });
  }
};
