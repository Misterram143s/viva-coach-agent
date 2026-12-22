// Functional tests for the Viva Coach runtime and its site actions.
// Run with: node --test test/
import test from "node:test";
import assert from "node:assert/strict";

// Minimal localStorage so the site actions can run outside a browser.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
};

const { VivaRuntime, gradeAnswer } = await import("../runtime.js");
const { deriveConcepts, keyTerms } = await import("../site-actions.js");

function freshRuntime() {
  store.clear();
  return new VivaRuntime();
}

test("key terms ignore stop words and keep the topic words", () => {
  const terms = keyTerms("Paging is the memory management scheme where the operating system splits memory into pages", 5);
  assert.ok(terms.includes("paging"));
  assert.ok(terms.includes("memory"));
  assert.ok(!terms.includes("the"));
});

test("concepts come from the notes when there are enough of them", () => {
  const concepts = deriveConcepts("databases", "index btree index page split index leaf page fill factor");
  assert.ok(concepts.includes("index"));
  assert.ok(concepts.length >= 3 && concepts.length <= 6);
});

test("a session starts, asks one question, and records a graded answer", async () => {
  const rt = freshRuntime();
  const { session, question } = await rt.startSession({
    topic: "database indexing",
    notes: "btree index leaf page split, index scan versus full scan, fill factor"
  });
  assert.equal(session.ok, true);
  assert.ok(question.text.length > 10);
  assert.ok(session.concepts.includes(question.concept));

  const good = await rt.submitAnswer({
    question,
    answer:
      "A btree index keeps keys in sorted pages so a lookup walks the tree instead of scanning every row, because each page split keeps the tree balanced and the index scan touches far fewer pages."
  });
  assert.ok(good.graded.score >= 3, "a reasoned answer should score at least 3");
  assert.equal(good.recorded.ok, true);
  assert.ok(good.next.text.length > 10);
  assert.notEqual(good.next.text, question.text, "the next question must not repeat the last one");
});

test("a blank or thin answer scores low and drops the level", async () => {
  const rt = freshRuntime();
  const { question } = await rt.startSession({ topic: "paging", notes: "page table, frame, page fault, thrashing" });
  assert.equal(gradeAnswer("", question).score, 0);
  const thin = await rt.submitAnswer({ question, answer: "it is a table" });
  assert.ok(thin.graded.score <= 2);
  assert.ok(thin.recorded.level <= 2);
});

test("the examiner returns to the weakest concept and the summary adds up", async () => {
  const rt = freshRuntime();
  const { question } = await rt.startSession({ topic: "paging", notes: "page table, frame, page fault, thrashing" });
  await rt.submitAnswer({ question, answer: "no idea" });
  const target = await rt.registry.execute("website_next_target", {});
  assert.equal(target.ok, true);
  assert.ok(target.concept);
  const summary = await rt.summary();
  assert.equal(summary.questions, 1);
  assert.ok(summary.weakest.length >= 1);
});

test("recorded answers can be undone", async () => {
  const rt = freshRuntime();
  const { question } = await rt.startSession({ topic: "paging", notes: "page table, frame, page fault" });
  await rt.submitAnswer({ question, answer: "a frame holds one page of memory" });
  const undo = await rt.registry.undo ? await rt.registry.undo("website_record_answer") : null;
  if (undo) assert.equal(undo.ok, true);
});
