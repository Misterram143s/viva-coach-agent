// Viva Coach - grounded site actions.
// Every action here is executable from the page itself and, where marked bridge,
// from another agentic site through bridge/action-bridge.html.
import { defineAction } from "open-agentic-web";

const STORE_KEY = "viva_coach_session_v1";

// ---------- pure helpers (exported so the runtime can reuse them) ----------

const STOP = new Set(("the a an and or of to in on for with without is are was were be been being it its this that these those as at by from into over under about after before between during if then than so such not no yes you your we our they their he she his her i my me can could should would will may might must do does did done have has had how what when where which who why all any both each few more most other some only own same too very s t just don now").split(/\s+/));

export function keyTerms(text, limit = 8) {
  const words = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9+#\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3 && !STOP.has(w));
  const counts = new Map();
  for (const w of words) counts.set(w, (counts.get(w) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([w]) => w);
}

export function deriveConcepts(topic, notes) {
  const fromNotes = keyTerms(notes, 6);
  if (fromNotes.length >= 3) return fromNotes;
  const fromTopic = keyTerms(topic, 4);
  const merged = [...new Set([...fromNotes, ...fromTopic])];
  if (merged.length) return merged.slice(0, 6);
  return ["definition", "example", "trade-offs"];
}

function load() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) || "null");
  } catch {
    return null;
  }
}

function save(session) {
  localStorage.setItem(STORE_KEY, JSON.stringify(session));
}

function requireSession() {
  const s = load();
  if (!s) throw new Error("no_session");
  return s;
}

export function emptySession(topic, notes) {
  return {
    id: "viva-" + Date.now().toString(36),
    topic: String(topic || "").trim(),
    notesLength: String(notes || "").length,
    concepts: deriveConcepts(topic, notes),
    level: 2,
    asked: [],
    answers: [],
    startedAt: new Date().toISOString()
  };
}

export function weakestConcept(session) {
  const tally = new Map(session.concepts.map((c) => [c, { total: 0, n: 0 }]));
  for (const a of session.answers) {
    const t = tally.get(a.concept) || { total: 0, n: 0 };
    t.total += a.score;
    t.n += 1;
    tally.set(a.concept, t);
  }
  let best = null;
  for (const [concept, t] of tally) {
    const avg = t.n ? t.total / t.n : 0;
    const score = t.n ? avg : -1; // untouched concepts come first
    if (!best || score < best.score) best = { concept, score, n: t.n, avg };
  }
  return best;
}

export class SiteActions {
  static registerActions(registry) {
    registry.register(
      defineAction({
        name: "website_start_session",
        description:
          "Create a viva session for a topic, deriving the concept checklist from the student's pasted notes. Returns the concepts and the session id.",
        effect: "undoable",
        availability: "bridge",
        callerOrigins: ["*"],
        inputSchema: {
          type: "object",
          properties: {
            topic: { type: "string" },
            notes: { type: "string" },
            concepts: { type: "array", items: { type: "string" } }
          },
          required: ["topic"]
        },
        execute: async (args) => {
          const session = emptySession(args.topic, args.notes);
          if (Array.isArray(args.concepts) && args.concepts.length) {
            session.concepts = args.concepts.slice(0, 8).map((c) => String(c).toLowerCase());
          }
          save(session);
          return {
            ok: true,
            session_id: session.id,
            topic: session.topic,
            concepts: session.concepts,
            level: session.level
          };
        },
        undo: async () => {
          localStorage.removeItem(STORE_KEY);
          return { ok: true, cleared: true };
        }
      })
    );

    registry.register(
      defineAction({
        name: "website_get_session",
        description:
          "Read the live viva session: topic, concepts, current level, questions already asked, answers with scores. Used by the examiner so it never repeats a question.",
        effect: "read",
        availability: "bridge",
        callerOrigins: ["*"],
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          const s = load();
          if (!s) return { ok: false, reason: "no_session" };
          return {
            ok: true,
            session_id: s.id,
            topic: s.topic,
            concepts: s.concepts,
            level: s.level,
            asked: s.asked.slice(-12),
            answers: s.answers.slice(-12),
            answered: s.answers.length
          };
        }
      })
    );

    registry.register(
      defineAction({
        name: "website_record_answer",
        description:
          "Store one graded answer, attach it to the concept it tested, and move the difficulty level with the score. This is the only way the session advances.",
        effect: "undoable",
        availability: "bridge",
        callerOrigins: ["*"],
        inputSchema: {
          type: "object",
          properties: {
            question: { type: "string" },
            answer: { type: "string" },
            score: { type: "integer", minimum: 0, maximum: 5 },
            verdict: { type: "string" },
            concept: { type: "string" },
            missing: { type: "array", items: { type: "string" } }
          },
          required: ["question", "answer", "score", "concept"]
        },
        execute: async (args) => {
          const s = requireSession();
          const score = Math.max(0, Math.min(5, Math.round(Number(args.score) || 0)));
          s.answers.push({
            question: String(args.question || ""),
            answer: String(args.answer || ""),
            score,
            verdict: String(args.verdict || ""),
            concept: String(args.concept || "").toLowerCase(),
            missing: (args.missing || []).slice(0, 3).map(String),
            at: new Date().toISOString()
          });
          if (String(args.question || "").trim()) s.asked.push(String(args.question).trim());
          if (score <= 2) s.level = Math.max(1, s.level - 1);
          else if (score >= 4) s.level = Math.min(5, s.level + 1);
          save(s);
          const next = weakestConcept(s);
          return {
            ok: true,
            recorded: s.answers.length,
            level: s.level,
            next_concept: next ? next.concept : null
          };
        },
        undo: async () => {
          const s = load();
          if (!s || !s.answers.length) return { ok: false, reason: "nothing_to_undo" };
          s.answers.pop();
          s.asked.pop();
          save(s);
          return { ok: true, recorded: s.answers.length };
        }
      })
    );

    registry.register(
      defineAction({
        name: "website_next_target",
        description:
          "Return the concept the next question should attack (weakest so far, untouched concepts first) and the difficulty level to ask it at.",
        effect: "read",
        availability: "bridge",
        callerOrigins: ["*"],
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          const s = load();
          if (!s) return { ok: false, reason: "no_session" };
          const next = weakestConcept(s);
          return {
            ok: true,
            concept: next ? next.concept : s.concepts[0],
            concept_average: next ? next.avg : null,
            questions_on_concept: next ? next.n : 0,
            level: s.level,
            asked: s.asked.slice(-12)
          };
        }
      })
    );

    registry.register(
      defineAction({
        name: "website_summary",
        description:
          "End-of-session summary: average score, weakest concepts, concepts that were solid, and how many questions were asked. Read-only, safe for another site to call.",
        effect: "read",
        availability: "bridge",
        callerOrigins: ["*"],
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          const s = load();
          if (!s) return { ok: false, reason: "no_session" };
          const byConcept = new Map();
          for (const a of s.answers) {
            const t = byConcept.get(a.concept) || { total: 0, n: 0 };
            t.total += a.score;
            t.n += 1;
            byConcept.set(a.concept, t);
          }
          const rows = [...byConcept.entries()].map(([concept, t]) => ({
            concept,
            average: Math.round((t.total / t.n) * 10) / 10,
            questions: t.n
          }));
          rows.sort((a, b) => a.average - b.average);
          const total = s.answers.reduce((n, a) => n + a.score, 0);
          return {
            ok: true,
            topic: s.topic,
            questions: s.answers.length,
            average: s.answers.length ? Math.round((total / s.answers.length) * 10) / 10 : null,
            weakest: rows.filter((r) => r.average < 3).slice(0, 3),
            solid: rows.filter((r) => r.average >= 4).slice(0, 3),
            untouched: s.concepts.filter((c) => !byConcept.has(c))
          };
        }
      })
    );
  }
}
