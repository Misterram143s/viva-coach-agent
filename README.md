# Viva Coach - an agent network that plays your examiner

An **agentic website** for the Open Agentic Web Challenge: a student pastes a topic and their
notes, and a small network of agents runs an oral exam (a viva) in the browser, one question at a
time, marking each answer and aiming the next question at the concept the student was weakest on.

Live site: https://misterram143s.github.io/viva-coach-agent/
Demo video (51s, silent screen recording with captions): https://misterram143s.github.io/viva-coach-agent/demo/viva-coach-demo.mp4

## Why this exists

In a lot of Indian engineering colleges the marks for a lab or a project are decided in a viva:
a teacher asks you to explain what you built, in person, with no script. Students revise by reading
notes, which does not train the thing being tested - answering a follow-up question out loud about
something you half remember. There is usually nobody to practise with.

Viva Coach is that practice partner. It asks, it marks, and it remembers what you were bad at.

## The agent network

The site publishes a data-only network at
[`viva_coach.network.json`](./viva_coach.network.json), declared in
[`agent-manifest.json`](./agent-manifest.json):

| Agent | Role | What it does |
| --- | --- | --- |
| `viva_front` | front agent | Routes each turn: new session, an answer to grade, or a summary request. Never asks two questions at once. |
| `viva_planner` | syllabus planner | Turns the topic plus pasted notes into a 3-8 concept checklist. |
| `viva_examiner` | examiner | Asks exactly one question at the level the session is on, aimed at the weakest concept, never repeating an asked question. |
| `viva_grader` | grader | Marks out of five, names what was missing, and writes the score back so the session moves. |

The graph is ordinary JSON, so any conforming runtime can load it. The site's own runtime
([`runtime.js`](./runtime.js)) does two things with it:

1. **Keyless mode** - a deterministic examiner and grader written in `runtime.js`. No model, no
   key, no server. This is what runs if you just open the page, and it is what the demo video shows.
2. **BYOK mode** - if the visitor pastes their own key (any OpenAI-compatible router, or Gemini),
   the agents follow their published instructions and call the same `website_*` actions through
   tool calling. The key stays in the tab and goes nowhere except the provider the visitor chose.

## The site actions

Tools are declared with JSON schemas, an effect class, and (for the two write actions) an undo
handler, in [`site-actions.js`](./site-actions.js):

| Action | Effect | Purpose |
| --- | --- | --- |
| `website_start_session` | undoable | Create the session, derive the concept checklist. |
| `website_get_session` | read | Topic, concepts, level, questions already asked, recent answers. |
| `website_record_answer` | undoable | Store a graded answer, attach it to its concept, move the level. |
| `website_next_target` | read | Weakest concept (untouched first) and the level to ask at. |
| `website_summary` | read | Average, weakest, solid, never asked. |

All state lives in the browser's local storage. There is no server, no account, no analytics, and
nothing leaves the page unless the visitor supplies their own model key.

## Being called by another agentic site

[`bridge/action-bridge.html`](./bridge/action-bridge.html) exposes the actions over the
`nsdeploy-actions-v1` postMessage protocol with a fail-closed origin check: only origins listed in
`peer_policy.allowed_origins` in the manifest are answered, and any write action needs a human
confirmation dialog in this page.

## Run it locally

```bash
npm install
npx open-agentic-web dev . --port 3000   # serves with CORS headers, /playground for tool testing
node --test test/runtime.test.mjs        # 6 functional tests
npx open-agentic-web validate .          # conformance check against MVP Profile 0.3
```

## Limits, stated plainly

- **The keyless examiner is rule based.** It picks the concept, the level and the question frame,
  and it grades on coverage of the concept's terms plus whether the answer gives a reason or an
  example. It cannot tell a clever wrong answer from a right one. With a key, the model does the
  grading instead, and the published instructions are stricter than the rules.
- **Concepts come from word frequency in the notes.** Paste thin notes and the checklist is thin.
- **No speech.** The student is told to say the answer out loud and then type it; nothing records
  audio.
- **One browser, one session.** State is local storage, so it does not follow the student to
  another device, and clearing site data ends the session.
- **The video is a silent screen recording.** The entrant explains the project on screen, in text
  captions over real footage of the site, not in a voice track.

Built for the Open Agentic Web Challenge (Cognizant AI Lab, MIT NANDA, Mozilla Otari, AWS).
