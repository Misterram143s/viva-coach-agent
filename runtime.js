// Viva Coach runtime.
// Loads the published agent network (agent-manifest.json + viva_coach.network.json),
// binds the site's own actions, and runs the network in the browser.
//
// Two ways to run it, same graph:
//   1. Keyless mode  - a deterministic examiner/grader written here, no model, no key.
//   2. BYOK mode     - the visitor's own OpenAI-compatible or Gemini key, agents follow
//                      the published instructions and call the same website_* actions.
import { createActionRegistry } from "open-agentic-web";
import { SiteActions, keyTerms } from "./site-actions.js";

const AGENT_ORDER = ["viva_front", "viva_planner", "viva_examiner", "viva_grader"];

export class VivaRuntime {
  constructor({ manifestUrl = "./agent-manifest.json" } = {}) {
    this.manifestUrl = manifestUrl;
    this.manifest = null;
    this.network = null;
    this.agents = new Map();
    this.registry = createActionRegistry({
      onActionExecuted: (record) =>
        this.trace("action", `${record.actionName || record.action}(${shortArgs(record.arguments)})`, record.result),
      onActionError: (record) =>
        this.trace("action", `${record.actionName || record.action} FAILED`, record.error)
    });
    SiteActions.registerActions(this.registry);
    this.traceLog = [];
  }

  trace(agent, label, detail) {
    const entry = {
      at: new Date().toISOString(),
      agent,
      label,
      detail: summarise(detail)
    };
    this.traceLog.push(entry);
    if (this.traceLog.length > 60) this.traceLog.shift();
    if (this.onTrace) this.onTrace(entry);
    return entry;
  }

  async load() {
    const manifest = await fetch(this.manifestUrl, { cache: "no-store" }).then((r) => {
      if (!r.ok) throw new Error("manifest_fetch_failed_" + r.status);
      return r.json();
    });
    this.manifest = manifest;
    const netMeta = manifest.networks?.[0];
    if (!netMeta) throw new Error("manifest_has_no_network");
    const url = new URL(netMeta.hocon, new URL(this.manifestUrl, location.href)).href;
    const network = await fetch(url, { cache: "no-store" }).then((r) => {
      if (!r.ok) throw new Error("network_fetch_failed_" + r.status);
      return r.json();
    });
    this.network = network;
    this.networkUrl = url;
    for (const tool of network.tools || []) {
      this.agents.set(tool.name, tool);
    }
    const missing = AGENT_ORDER.filter((n) => !this.agents.has(n));
    if (missing.length) throw new Error("network_missing_agents:" + missing.join(","));
    this.trace("runtime", `loaded network ${netMeta.name}`, {
      front_man: netMeta.front_man,
      agents: [...this.agents.keys()]
    });
    return this;
  }

  get agentList() {
    return [...this.agents.values()].map((a) => ({ name: a.name, role: a.role }));
  }

  // ---------------- keyless mode ----------------

  async startSession({ topic, notes }) {
    this.trace("viva_front", "route: new session", { topic });
    const res = await this.registry.execute("website_start_session", { topic, notes });
    if (!res?.ok) throw new Error("start_failed");
    this.trace("viva_planner", "concept checklist", res.concepts);
    const q = await this.nextQuestion();
    return { session: res, question: q };
  }

  async nextQuestion() {
    const target = await this.registry.execute("website_next_target", {});
    if (!target?.ok) throw new Error("no_session");
    this.trace("viva_examiner", "picked target", {
      concept: target.concept,
      level: target.level
    });
    const question = buildQuestion(target.concept, target.level, target.asked || []);
    return { text: question.text, concept: question.concept, level: target.level };
  }

  async submitAnswer({ question, answer }) {
    this.trace("viva_front", "route: answer received", { question });
    const graded = gradeAnswer(answer, question, this.lastConceptTerms || []);
    this.trace("viva_grader", `scored ${graded.score}/5`, graded);
    const rec = await this.registry.execute("website_record_answer", {
      question: question.text,
      answer,
      score: graded.score,
      verdict: graded.verdict,
      concept: question.concept,
      missing: graded.missing
    });
    const next = await this.nextQuestion();
    return { graded, recorded: rec, next };
  }

  async summary() {
    return this.registry.execute("website_summary", {});
  }

  // ---------------- BYOK mode ----------------

  async runTurnWithModel({ prompt, provider, apiKey, baseUrl, model }) {
    if (!apiKey) throw new Error("missing_key");
    const tools = this.registry.catalog().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema || { type: "object", properties: {} }
    }));
    const front = this.agents.get("viva_front");
    const specialists = [...this.agents.values()]
      .filter((a) => a.name !== "viva_front")
      .map((a) => `- ${a.name} (${a.role}): ${a.instructions}`)
      .join("\n");
    const system =
      (front?.instructions || "") +
      "\n\nSpecialist agents you may rely on (their instructions are public):\n" +
      specialists +
      "\n\nAnswer in plain text for the student. Use the website_* tools for every fact about the session.";

    const messages = [
      { role: "system", content: system },
      { role: "user", content: prompt }
    ];

    for (let step = 0; step < 5; step++) {
      const reply =
        provider === "gemini"
          ? await callGemini({ apiKey, model: model || "gemini-2.0-flash", messages, tools })
          : await callOpenAICompatible({
              apiKey,
              baseUrl: baseUrl || this.manifest?.llm_router?.base_url || "https://api.otari.ai/api/v1",
              model: model || this.manifest?.llm_router?.default_model || "alibaba/qwen3.8-flash",
              messages,
              tools
            });
      if (reply.toolCalls?.length) {
        messages.push({ role: "assistant", content: reply.text || "", tool_calls: reply.rawToolCalls });
        for (const call of reply.toolCalls) {
          const result = await this.registry.execute(call.name, call.arguments || {});
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: JSON.stringify(result).slice(0, 4000)
          });
        }
        continue;
      }
      return { text: reply.text, steps: step + 1 };
    }
    return { text: "The agent stopped after five steps without a final answer.", steps: 5 };
  }
}

// ---------------- deterministic examiner ----------------

const LEVEL_FRAMES = {
  1: (c) => `Define ${c} in one or two sentences.`,
  2: (c) => `Explain how ${c} works, in your own words.`,
  3: (c) => `Compare ${c} with the alternative a teacher would bring up, and say when you would pick each.`,
  4: (c) => `What breaks if ${c} is wrong or missing, and how would you notice?`,
  5: (c) => `Design a small system that depends on ${c}. State one trade-off you accepted.`
};

function buildQuestion(concept, level, asked) {
  const c = String(concept || "the topic").replace(/-/g, " ");
  const lvl = Math.max(1, Math.min(5, Number(level) || 2));
  let text = LEVEL_FRAMES[lvl](c);
  let bump = 0;
  while (asked.includes(text) && bump < 4) {
    bump += 1;
    text = LEVEL_FRAMES[Math.min(5, lvl + bump)](c);
  }
  if (asked.includes(text)) {
    text = `${text} Give one concrete example from your own project.`;
  }
  return { text, concept: c };
}

const REASON_WORDS = ["because", "since", "so that", "therefore", "which means", "as a result"];
const EXAMPLE_WORDS = ["for example", "e.g", "such as", "like when", "in my project", "for instance"];

export function gradeAnswer(answer, question, conceptTerms = []) {
  const text = String(answer || "").trim();
  const lower = text.toLowerCase();
  if (!text) {
    return { score: 0, verdict: "Blank answer. In a viva that is a zero.", missing: [], concept: question.concept };
  }
  const terms = [...new Set([...conceptTerms, ...keyTerms(question.concept, 4)])];
  const present = terms.filter((t) => lower.includes(t));
  const coverage = terms.length ? present.length / terms.length : 0.5;
  const words = lower.split(/\s+/).filter(Boolean).length;
  const hasReason = REASON_WORDS.some((w) => lower.includes(w));
  const hasExample = EXAMPLE_WORDS.some((w) => lower.includes(w));

  let score = 1 + coverage * 3;
  if (hasReason) score += 0.7;
  if (hasExample) score += 0.5;
  if (words < 12) score = Math.min(score, 2);
  if (words > 45) score = Math.min(5, score + 0.2);
  score = Math.max(0, Math.min(5, Math.round(score)));

  const missing = terms.filter((t) => !lower.includes(t)).slice(0, 3);
  const verdict =
    score >= 4
      ? "Solid: you explained it and gave a reason. That is what the examiner is listening for."
      : score === 3
      ? "Mostly right, but thin. Add the reason it works and you move up."
      : "Not there yet: the answer did not touch the concept the question was testing.";
  return { score, verdict, missing, concept: question.concept, words, coverage: Math.round(coverage * 100) / 100 };
}

// ---------------- model adapters ----------------

async function callOpenAICompatible({ apiKey, baseUrl, model, messages, tools }) {
  const url = baseUrl.replace(/\/$/, "") + "/chat/completions";
  const body = {
    model,
    messages: messages.map((m) =>
      m.role === "tool"
        ? { role: "tool", tool_call_id: m.tool_call_id, content: m.content }
        : m.tool_calls
        ? { role: "assistant", content: m.content || "", tool_calls: m.tool_calls }
        : { role: m.role, content: m.content }
    ),
    temperature: 0.4
  };
  if (tools.length) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.inputSchema }
    }));
    body.tool_choice = "auto";
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + apiKey },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error("model_http_" + res.status);
  const json = await res.json();
  const msg = json.choices?.[0]?.message || {};
  const rawToolCalls = msg.tool_calls || [];
  return {
    text: msg.content || "",
    rawToolCalls,
    toolCalls: rawToolCalls.map((c) => ({
      id: c.id,
      name: c.function?.name,
      arguments: safeJson(c.function?.arguments)
    }))
  };
}

async function callGemini({ apiKey, model, messages, tools }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const contents = messages
    .filter((m) => m.role === "user" || m.role === "tool")
    .map((m) => ({ role: "user", parts: [{ text: m.role === "tool" ? `Tool result (${m.name}): ${m.content}` : m.content }] }));
  const body = {
    contents,
    systemInstruction: system ? { parts: [{ text: system }] } : undefined,
    generationConfig: { temperature: 0.4 }
  };
  if (tools.length) {
    body.tools = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.inputSchema
        }))
      }
    ];
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error("gemini_http_" + res.status);
  const json = await res.json();
  const parts = json.candidates?.[0]?.content?.parts || [];
  const calls = parts.filter((p) => p.functionCall).map((p, i) => ({
    id: "gem-" + i,
    name: p.functionCall.name,
    arguments: p.functionCall.args || {}
  }));
  const text = parts.filter((p) => p.text).map((p) => p.text).join("\n");
  return { text, toolCalls: calls, rawToolCalls: calls };
}

function safeJson(s) {
  if (!s) return {};
  if (typeof s === "object") return s;
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

function shortArgs(args) {
  const keys = Object.keys(args || {});
  if (!keys.length) return "";
  return keys
    .slice(0, 3)
    .map((k) => {
      const v = args[k];
      const s = typeof v === "string" ? v : JSON.stringify(v);
      return `${k}=${String(s).slice(0, 40)}`;
    })
    .join(", ");
}

function summarise(detail) {
  if (detail == null) return "";
  const flat = (v) =>
    v && typeof v === "object" ? JSON.stringify(v).slice(0, 80) : String(v).slice(0, 80);
  if (Array.isArray(detail)) return detail.slice(0, 6).map(flat).join(", ");
  if (typeof detail === "object") {
    const keys = Object.keys(detail).slice(0, 6);
    return keys.map((k) => `${k}: ${flat(detail[k])}`).join(" | ");
  }
  return String(detail).slice(0, 200);
}
