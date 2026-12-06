const Anthropic = require("@anthropic-ai/sdk");
const PrReview = require("../model/PrReviewModel");
const McpTool = require("../model/McpToolModel.js");
const McpProject = require("../model/McpProjectModel.js");
const aiUsage = require("./aiUsageService.js");
const { modelFor } = require("./modelRouter.js");
const prDiff = require("./prDiffService");
const mcpLab = require("./mcpLabService.js");
const secrets = require("./secretRedactor.js");
const mcpQa = require("./mcpQaService.js");
const businessRules = require("./businessRuleService.js");
const { getOctokit } = require("./githubService");

// The QA review of a merged pull request, for an MCP server.
//
// The MCP counterpart of prReviewService, and it answers the same question:
// does this PR do what it said it would? The criteria live in the PR's title and
// description — that is where a team writes them — and each one is checked by
// invoking the tools of the LIVE server, in the order the criteria give, because
// a criterion often depends on what the previous one left behind ("create an
// order, then check it shows up").
//
// Two things are deliberately different from the API side:
//
//   - The environment needs no configuring. An MCP project IS a server URL, so
//     the review runs against the project the watcher is tied to.
//   - A step is a tool plus arguments, not a request with a URL, so the
//     evidence is stored as args/result (see PrReviewModel).
//
// Olivia's verdict is advice. The PR's author decides.

// A merge touching many tools is reviewed on the first criteria only, so one big
// refactor can't spend the month's budget.
const MAX_CRITERIA = 8;
const MAX_STEPS_PER_CRITERION = 6;
// Breaking what the PR touched, per tool. Same shape of budget as the API side:
// a refactor that touches thirty tools must not spend the month on one merge.
const MAX_TOOLS = 10;
const MAX_CASES_PER_TOOL = 8;
const MAX_QUESTIONS_PER_TOOL = 3;
const MAX_QUESTIONS = 6;
const MAX_DIFF_CHARS = 15000;
const MAX_BODY_CHARS = 3000;
const MAX_RESULT_CHARS = 4000;

let _anthropic = null;
function getAnthropic() {
  if (!_anthropic) {
    _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY || "missing" });
  }
  return aiUsage.meter(_anthropic, {
    payer: "platform",
    action: "mcp_pr_review",
    surface: "mcp",
  });
}

function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
      return JSON.parse(m[0]);
    } catch (_) {
      return null;
    }
  }
}

function extractText(resp) {
  return (resp?.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
}

// The tool's answer as text, capped. An MCP result is usually a JSON string
// inside a content block, so the judge reads what the caller would read.
function resultText(toolResponse) {
  if (!toolResponse) return "";
  const parts = (toolResponse.content || [])
    .map((c) => (typeof c?.text === "string" ? c.text : ""))
    .filter(Boolean);
  const text = parts.join("\n") || JSON.stringify(toolResponse);
  return text.slice(0, MAX_RESULT_CHARS);
}

async function fetchPullRequest(installationId, owner, repo, prNumber) {
  const octokit = await getOctokit(installationId);
  const { data } = await octokit.request(
    "GET /repos/{owner}/{repo}/pulls/{pull_number}",
    { owner, repo, pull_number: prNumber }
  );
  return { title: data.title || "", body: data.body || "" };
}

const CRITERIA_SYSTEM = `You read a merged pull request for a repository that contains an MCP server, and list what the PR promises — its acceptance criteria.

Use explicit criteria when the description has them (an "Acceptance criteria" section, a checklist). Otherwise derive them from what the title and description promise. Do not invent requirements the text doesn't state.

You also receive the tools the live MCP server exposes. Map each criterion to the tools that would prove it.

Return STRICT JSON only:
{"criteria":[{"text":"one sentence","tools":["tool_name"],"testable":"mcp"}]}

Rules:
- "tools" must be names copied exactly from the list. Use [] when the criterion is about something else.
- "testable":"manual" for anything that cannot be checked by calling tools (a UI change, documentation wording, a human decision).
- One criterion per promise, in the order the PR states them: later ones may depend on what earlier ones do.
- Return {"criteria":[]} if the description states nothing checkable.`;

const PLAN_SYSTEM = `You turn acceptance criteria into ordered MCP tool invocations that prove them.

You receive the numbered criteria, the PR description (which may give real ids, data, and the order to run things in), and the schemas of the tools involved.

For EACH criterion that can be checked by calling tools, write the ordered steps that prove it: usually one invocation, sometimes a few (call the tool that changes something, then call the one that reads it back). Steps run one after another against the same live server, in the criteria's order, so a step may rely on the state an earlier one left.

Return STRICT JSON only:
{"plan":[{"criterion":1,"steps":[{"tool":"tool_name","args":{},"assertions":["plain-English check on the result"],"capture":{"orderId":"$.id"}}]}]}

Rules:
- One entry per criterion number, in order. Skip criteria marked [manual].
- "args" must validate against that tool's inputSchema. Use values the PR description gives; never invent an id that must already exist.
- A value from an earlier step is referenced as "{{name}}", where name was captured by that step's "capture" ({"name":"$.path.in.result"}).
- If a criterion needs data you cannot create or cannot know, return its steps as [] and say why in "blocked": "what is missing".
- "assertions" are 1 to 3 checks decidable from THAT result alone, and they must be able to FAIL: assert the specific value the criterion promises, never "it returned something".
- Return {"plan":[]} if nothing can be checked.`;

const JUDGE_SYSTEM = `You check whether an MCP tool's result satisfies plain-English assertions.

You receive the tool, the arguments it was called with, the result, and the assertions.

Return STRICT JSON only:
{"results":[{"assertion":"copied verbatim","passed":true,"reason":"one short sentence"}]}

Rules:
- Judge ONLY from the result you were given.
- An error result fails any assertion about successful behaviour — unless the assertion is that it should be rejected.
- Be strict: if the result does not show what the assertion claims, it did not pass.`;

/** What the PR promises, mapped onto the tools the server has. */
async function extractCriteria({ title, body, toolNames, client }) {
  const resp = await client.messages.create({
    model: modelFor("diff"),
    max_tokens: 2000,
    system: CRITERIA_SYSTEM,
    messages: [
      {
        role: "user",
        content: JSON.stringify(
          {
            title,
            description: (body || "").slice(0, MAX_BODY_CHARS),
            tools: toolNames,
          },
          null,
          2
        ),
      },
    ],
  });
  const parsed = parseJson(extractText(resp));
  const allowed = new Set(toolNames);
  return (Array.isArray(parsed?.criteria) ? parsed.criteria : [])
    .slice(0, MAX_CRITERIA)
    .map((c) => ({
      text: String(c.text || "").trim(),
      // Stored in `endpoints` so one model serves both reviews; for MCP these
      // are tool names.
      endpoints: (Array.isArray(c.tools) ? c.tools : []).filter((t) => allowed.has(t)),
      testable: c.testable === "manual" ? "manual" : "mcp",
      status: c.testable === "manual" ? "manual" : "untested",
    }))
    .filter((c) => c.text);
}

/** The ordered invocations that prove each criterion. */
async function planSteps({ criteria, tools, prBody, client }) {
  const checkable = criteria
    .map((c, i) => ({ n: i + 1, ...c }))
    .filter((c) => c.testable === "mcp");
  if (!checkable.length) return [];

  const named = new Map(tools.map((t) => [t.name, t]));
  const involved = [
    ...new Set(checkable.flatMap((c) => c.endpoints)),
  ].map((name) => named.get(name)).filter(Boolean);

  const resp = await client.messages.create({
    model: modelFor("suites"),
    max_tokens: 4000,
    system: PLAN_SYSTEM,
    messages: [
      {
        role: "user",
        content: JSON.stringify(
          {
            criteria: checkable.map((c) => ({
              criterion: c.n,
              text: c.text,
              tools: c.endpoints,
            })),
            prDescription: (prBody || "").slice(0, MAX_BODY_CHARS),
            tools: (involved.length ? involved : tools).map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
              outputSchema: t.outputSchema,
            })),
          },
          null,
          2
        ),
      },
    ],
  });

  const parsed = parseJson(extractText(resp));
  return (Array.isArray(parsed?.plan) ? parsed.plan : []).map((entry) => ({
    criterion: Number(entry.criterion) || 0,
    blocked: String(entry.blocked || ""),
    steps: (Array.isArray(entry.steps) ? entry.steps : [])
      .slice(0, MAX_STEPS_PER_CRITERION)
      .filter((s) => s && named.has(s.tool))
      .map((s) => ({
        tool: s.tool,
        args: s.args && typeof s.args === "object" ? s.args : {},
        assertions: (Array.isArray(s.assertions) ? s.assertions : []).slice(0, 3),
        capture: s.capture && typeof s.capture === "object" ? s.capture : null,
      })),
  }));
}

// "$.order.id" against a parsed result. Kept tiny on purpose: the planner is
// told to use simple paths, and a half-implemented JSONPath would fail in ways
// nobody could debug from a review.
function readPath(value, path) {
  const parts = String(path || "")
    .replace(/^\$\.?/, "")
    .split(".")
    .filter(Boolean);
  let cur = value;
  for (const part of parts) {
    if (cur == null) return undefined;
    const idx = part.match(/^(\w+)\[(\d+)\]$/);
    if (idx) {
      cur = cur[idx[1]];
      if (!Array.isArray(cur)) return undefined;
      cur = cur[Number(idx[2])];
    } else {
      cur = cur[part];
    }
  }
  return cur;
}

/** Replace {{name}} in args with what an earlier step captured. */
function fillRefs(args, captured) {
  const swap = (value) => {
    if (typeof value === "string") {
      const m = value.match(/^\{\{(\w+)\}\}$/);
      // A whole-value ref keeps the captured type (an id stays a number). When
      // nothing was captured, the placeholder STAYS: returning undefined drops
      // the key from the JSON, and the missing-data check — which looks for
      // "{{" — would then see a clean object and invoke the tool without the
      // argument the plan required.
      if (m) return captured[m[1]] === undefined ? value : captured[m[1]];
      return value.replace(/\{\{(\w+)\}\}/g, (_, k) =>
        captured[k] === undefined ? `{{${k}}}` : String(captured[k])
      );
    }
    if (Array.isArray(value)) return value.map(swap);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v)]));
    }
    return value;
  };
  return swap(args);
}

function hasUnfilledRef(args) {
  return JSON.stringify(args || {}).includes("{{");
}

async function judge({ tool, args, result, assertions, client }) {
  if (!assertions.length) return [];
  const resp = await client.messages.create({
    model: modelFor("judge"),
    max_tokens: 1200,
    system: JUDGE_SYSTEM,
    messages: [
      {
        role: "user",
        content: JSON.stringify({ tool, args, result, assertions }, null, 2),
      },
    ],
  });
  const parsed = parseJson(extractText(resp));
  const byText = new Map(
    (Array.isArray(parsed?.results) ? parsed.results : []).map((r) => [r.assertion, r])
  );
  return assertions.map((a) => {
    const r = byText.get(a);
    return {
      assertion: a,
      // No verdict means not proven. Defaulting to passed is how a review
      // starts approving things nobody checked.
      passed: r ? r.passed === true : false,
      reason: r?.reason || "The judge returned no verdict for this check.",
    };
  });
}

// ---------------------------------------------------------------------------
// Beyond the ticket: try to break what the PR changed.
//
// The acceptance criteria prove the PR did what it promised. This proves it
// didn't break anything else — the same five kinds of case the API side writes,
// asked of a tool instead of an endpoint.
// ---------------------------------------------------------------------------

const PROBE_SYSTEM = `You are a senior QA engineer reviewing a merged pull request on an MCP server. Your job is to prove the change does what the ticket asked AND to break it.

You receive one tool the PR added or changed, the PR's ACCEPTANCE CRITERIA, what changed, the diff, and the team's approved business rules.

The acceptance criteria were already checked, in order, before you. Do not repeat them. Those checks may have changed data (an order's status, a product's stock): never assume a resource is in the state the PR description started from. Prefer data you create in the same case; if a case depends on a state you can't guarantee, mark it blocked.

Write cases of these types:
- "functional": the tool does what this PR intended.
- "business_rule": each relevant business rule still holds. Try to violate it.
- "boundary": missing and extra arguments, wrong types, null, empty strings, min/max values, negative numbers, unicode, very long strings.
- "security": another user's resource ids (IDOR), arguments that try to read or write what the tool must not reach, injection in string arguments, a prompt injection in a free-text argument.
- "regression": behaviour that existed before this PR and must keep working.

An MCP tool reports a refusal as an error or as an error result, and that is often the CORRECT answer. Say so in the assertions: for a case that must be rejected, the assertion is that the tool refuses and explains why, NOT that it succeeds.

Then list QUESTIONS for the team: things the expected behaviour depends on that neither the diff nor the rules answer ("Can a tool called by any client read another tenant's orders?"). Only real doubts that change what the ticket should do, at most ${MAX_QUESTIONS_PER_TOOL}. Never ask about roles or permissions unless the schema or the PR mentions them.

Return STRICT JSON only:
{
  "cases": [{
    "type": "functional|business_rule|boundary|security|regression",
    "name": "short name",
    "covers": "one sentence: what this proves",
    "args": {},
    "assertions": ["plain-language check on what the tool returns"],
    "expectsError": false,
    "blocked": false,
    "needs": ""
  }],
  "questions": ["..."]
}

Rules:
- At most ${MAX_CASES_PER_TOOL} cases, at least one of each type that applies.
- "args" must obey the tool's input schema, except where breaking it IS the case.
- NEVER invent an id. If a case needs a real id of a resource in a specific state and no other tool in the list can create or find it, still write the case but set "blocked": true and "needs": "what data is missing, in one sentence", and ask for it in "questions".
- "expectsError": true when a correct server REFUSES the call. Then a refusal passes and a success fails.
- Never write destructive cases against data you didn't create in the same case.`;

/** One probe case, invoked and judged. The evidence is the args and the result. */
async function runToolCase({ c, toolName, config, client, companyId, userId, source = "review" }) {
  const type = PrReview.TEST_TYPES.includes(c.type) ? c.type : "functional";
  const assertions = (Array.isArray(c.assertions) ? c.assertions : [])
    .map((a) => String(a).slice(0, 300))
    .slice(0, 8);
  // The tool is called with the real arguments; what gets SAVED is a copy with
  // credentials masked. Evidence is shown to people and kept in the database,
  // and an argument called "api_key" is not ours to store.
  const realArgs = c.args ?? {};
  const safeArgs = secrets.redact(realArgs);
  const base = {
    type,
    endpoint: toolName,
    tool: toolName,
    name: String(c.name || toolName).slice(0, 160),
    covers: String(c.covers || "").slice(0, 300),
    assertions,
    source,
    args: safeArgs.value,
    redacted: safeArgs.redacted,
  };

  // Asked for, never guessed: a case that needs an id nobody has is reported as
  // blocked, not run with an invented value.
  if (c.blocked === true) {
    return {
      ...base,
      blocked: true,
      needs: String(c.needs || "data in the right state").slice(0, 300),
    };
  }

  let invocation;
  try {
    invocation = await mcpLab.invokeTool({
      config,
      toolName,
      args: realArgs,
      saveTrace: false,
      companyId,
      userId,
    });
  } catch (err) {
    return {
      ...base,
      passed: false,
      isError: true,
      unreachable: true,
      result: { error: err.message },
      reason: `The tool could not be invoked: ${err.message}`,
    };
  }

  const response = invocation.toolResponse;
  const isError = invocation.status === "error" || response?.isError === true;
  // Masked once, then used for everything: what is judged, what is stored and
  // what is shown. The judge is Claude, so a credential the tool returned has
  // no business there either.
  const safeResult = secrets.redactText(resultText(response));
  const text = safeResult.value;
  const redacted = safeArgs.redacted || safeResult.redacted;

  // A case that must be refused is judged the other way round: the refusal is
  // the pass. Without this every security and boundary case would "fail".
  if (c.expectsError === true) {
    return {
      ...base,
      redacted,
      passed: isError,
      isError,
      result: text,
      reason: isError
        ? "The tool refused the call, as it should."
        : "The tool accepted a call it should have refused.",
    };
  }

  let judgeError = "";
  const verdicts = await judge({ tool: toolName, args: base.args, result: text, assertions, client }).catch(
    (err) => {
      judgeError = err.message || String(err);
      return [];
    }
  );
  const unproven = judgeError
    ? `The result could not be judged: ${judgeError}`
    : verdicts.length === 0
      ? "This case was written with nothing to check, so it proves nothing."
      : "";

  return {
    ...base,
    redacted,
    passed: !isError && !unproven && verdicts.every((v) => v.passed),
    isError,
    result: text,
    reason: isError
      ? "The tool returned an error."
      : unproven ||
        verdicts
          .filter((v) => !v.passed)
          .map((v) => `${v.assertion}: ${v.reason}`)
          .join(" · "),
  };
}

/** Cases and questions for one tool the PR touched, executed. */
async function probeTool({
  tool,
  allToolNames = [],
  change,
  diffText,
  criteria = [],
  config,
  scope,
  companyId,
  userId,
  client,
}) {
  const rules = await businessRules
    .rulesForTool({ companyId, ...scope, toolName: tool.name })
    .catch(() => []);

  const resp = await client.messages.create({
    model: modelFor("bughunt"),
    max_tokens: 8000,
    system: PROBE_SYSTEM,
    messages: [
      {
        role: "user",
        content:
          `TOOL:\n${JSON.stringify(
            {
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              outputSchema: tool.outputSchema,
            },
            null,
            2
          )}\n\n` +
          `OTHER TOOLS ON THIS SERVER (usable to set up data): ${allToolNames.join(", ")}\n\n` +
          `ACCEPTANCE CRITERIA OF THIS PR:\n${
            criteria.map((c, i) => `${i + 1}. ${c.text}`).join("\n") || "(none stated)"
          }\n\n` +
          `WHAT THIS PR CHANGED HERE: ${change || "new tool"}\n\n` +
          `DIFF:\n${String(diffText || "").slice(0, MAX_DIFF_CHARS)}` +
          businessRules.rulesNote(rules),
      },
    ],
  });

  const parsed = parseJson(extractText(resp)) || {};
  const cases = (Array.isArray(parsed.cases) ? parsed.cases : []).slice(0, MAX_CASES_PER_TOOL);
  const tests = [];
  for (const c of cases) {
    tests.push(
      await runToolCase({ c, toolName: tool.name, config, client, companyId, userId })
    );
  }
  const questions = (Array.isArray(parsed.questions) ? parsed.questions : [])
    .slice(0, MAX_QUESTIONS_PER_TOOL)
    .map((q) => ({ text: String(q).slice(0, 500), endpoint: tool.name }));
  return { tests, questions };
}

/** A question, once: the same doubt from three tools is still one question. */
function addQuestion(review, text, toolName) {
  if (review.questions.some((q) => q.text === text)) return;
  review.questions.push({ text: String(text).slice(0, 500), endpoint: toolName || "" });
}

// ---------------------------------------------------------------------------
// Reporting: sort the findings as a QA lead would, decide the verdict, and
// leave the comment on the pull request.
// ---------------------------------------------------------------------------

const TRIAGE_SYSTEM = `You are a senior QA lead reviewing your team's findings on a pull request before reporting them. Be strict: only the PR's own defects may block it.

You receive the PR's diff, the tool invocations the review itself made that changed data (in order), and numbered failed tests, bugs and questions. The system under review is an MCP server: a test calls a tool with arguments and reads what it returns.

Classify every failed test:
- "pr_bug": the behaviour this PR added or changed is wrong.
- "pre_existing": a real defect in code this PR didn't touch (it would have failed before the PR too).
- "needs_data": it failed because of the data's state, often state the review itself changed earlier (an order it had already cancelled), or because it had to invent an id. Not a defect.
- "environment": the server could not be reached, or a gateway answered instead of the tool (a transport error, a timeout, an auth wall in front of the server). Not the tool's behaviour.
- "olivia_check": the tool behaved acceptably and the check was wrong (a refusal that was the correct answer, a conditional assertion that didn't apply, the value was correct in another shape).

Classify every bug with the same words; "olivia_check" and "environment" mean it isn't a bug.

Keep at most ${MAX_QUESTIONS} questions: the ones whose answer changes what this ticket must do. Drop generic ones (roles, when the server has no roles; formats nobody asked about).

Return STRICT JSON only:
{"tests":[{"i":0,"as":"pr_bug","note":"one short sentence"}],"bugs":[{"i":0,"as":"pre_existing","note":""}],"keepQuestions":[0,2]}`;

/**
 * The last step before reporting: every failure and bug is sorted into the PR's
 * fault or not. Only the PR's own defects block it; pre-existing bugs are listed
 * to open separately; state problems become missing data; Olivia's own mistaken
 * checks and unreachable servers stop counting as defects.
 */
async function triageFindings({ review, diffText, client }) {
  const failed = review.tests
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => !t.passed && !t.blocked);
  if (!failed.length && !review.bugs.length && review.questions.length <= MAX_QUESTIONS) return;

  // What the review itself changed, in order: the usual reason a later call
  // "fails" is that an earlier one already moved the data.
  const mutations = review.tests
    .filter((t) => t.tool && !t.isError && t.args && Object.keys(t.args).length)
    .map((t) => `${t.tool} ${JSON.stringify(t.args).slice(0, 200)}`);
  const brief = (value) => {
    const str = typeof value === "string" ? value : JSON.stringify(value ?? null);
    return str.length > 300 ? `${str.slice(0, 300)}…` : str;
  };

  const resp = await client.messages.create({
    model: modelFor("bughunt"),
    max_tokens: 6000,
    system: TRIAGE_SYSTEM,
    messages: [
      {
        role: "user",
        content:
          `DIFF:\n${String(diffText || "").slice(0, 10000)}\n\n` +
          `TOOL CALLS THE REVIEW MADE, IN ORDER:\n${mutations.join("\n") || "(none)"}\n\n` +
          `FAILED TESTS:\n${
            failed
              .map(
                ({ t }, n) =>
                  `${n}. [${t.type}] ${t.tool} · ${t.name} · args ${brief(t.args)} · ${t.reason} · returned: ${brief(t.result)}`
              )
              .join("\n") || "(none)"
          }\n\n` +
          `BUGS:\n${
            review.bugs
              .map((b, n) => `${n}. [${b.severity}] ${b.endpoint} · ${b.title}: ${b.description}`)
              .join("\n") || "(none)"
          }\n\n` +
          `QUESTIONS:\n${review.questions.map((q, n) => `${n}. ${q.text}`).join("\n") || "(none)"}`,
      },
    ],
  });
  const parsed = parseJson(extractText(resp)) || {};

  for (const r of Array.isArray(parsed.tests) ? parsed.tests : []) {
    const t = failed[r.i]?.t;
    if (!t) continue;
    const note = String(r.note || "").slice(0, 300);
    if (r.as === "needs_data") {
      t.blocked = true;
      t.needs = note || "data in the right state";
      t.reason = `Blocked: needs ${t.needs}`;
    } else if (r.as === "olivia_check" || r.as === "environment") {
      t.passed = true;
      t.triage = r.as;
      t.triageNote = note;
      t.reason =
        r.as === "environment"
          ? `Passed: the server could not answer (${note})`
          : `Passed: ${note}`;
    } else if (r.as === "pre_existing") {
      t.triage = "pre_existing";
      t.triageNote = note;
    }
  }

  const drop = new Set();
  for (const r of Array.isArray(parsed.bugs) ? parsed.bugs : []) {
    const b = review.bugs[r.i];
    if (!b) continue;
    if (["olivia_check", "environment", "needs_data"].includes(r.as)) drop.add(r.i);
    else if (r.as === "pre_existing") {
      b.introduced = false;
      b.triageNote = String(r.note || "").slice(0, 300);
    }
  }
  if (drop.size) review.bugs = review.bugs.filter((_, i) => !drop.has(i));

  const keep = Array.isArray(parsed.keepQuestions)
    ? parsed.keepQuestions.filter((n) => review.questions[n]).slice(0, MAX_QUESTIONS)
    : null;
  if (keep) review.questions = keep.map((n) => review.questions[n]);
  else if (review.questions.length > MAX_QUESTIONS) {
    review.questions = review.questions.slice(0, MAX_QUESTIONS);
  }
}

/** Each criterion's result, from the tests tied to it. */
function criteriaStatus(criteria, tests) {
  return criteria.map((c, i) => {
    if (c.testable === "manual") return "manual";
    const mine = tests.filter((t) => t.criterion === i);
    // A test that never reached the server says nothing about the criterion.
    const ran = mine.filter((t) => !t.blocked && !t.unreachable);
    if (ran.some((t) => !t.passed)) return "not_met";
    if (ran.length) return "met";
    if (mine.some((t) => t.blocked)) return "blocked";
    return "untested";
  });
}

/**
 * Olivia's verdict from the results.
 * fail:   a test of any type failed.
 * review: nothing failed, but tests couldn't run, nothing ran, or there are
 *         questions only the team can answer.
 * pass:   tests ran, all passed, nothing left open.
 */
function verdictFor(tests, questions, errors = []) {
  const blocked = tests.filter((t) => t.blocked);
  // A pre-existing bug is real but not this PR's: listed, never blocking.
  tests = tests.filter((t) => !t.blocked && t.triage !== "pre_existing");
  const failed = tests.filter((t) => t.passed === false && !t.unreachable);
  if (failed.length) {
    return { verdict: "fail", reason: `${failed.length} of ${tests.length} tests failed.` };
  }
  const unreachable = tests.filter((t) => t.unreachable);
  if (blocked.length) {
    return {
      verdict: "review",
      reason: `${blocked.length} tests are blocked waiting for data; ${tests.length} ran and passed.`,
    };
  }
  if (!tests.length || unreachable.length || errors.length) {
    return {
      verdict: "review",
      reason: !tests.length
        ? "No tests could be run for this change."
        : `${unreachable.length || errors.length} tests or tools could not be checked.`,
    };
  }
  if (questions.length) {
    return {
      verdict: "review",
      reason: `All ${tests.length} tests passed, with ${questions.length} open questions for the team.`,
    };
  }
  return { verdict: "pass", reason: `All ${tests.length} tests passed.` };
}

/**
 * The verdict for a whole review. The criteria come first: a PR that doesn't do
 * what its ticket asked fails, however well its tools behave.
 */
function verdictForReview(review, errors = []) {
  const criteria = review.criteria || [];
  const statuses = criteriaStatus(criteria, review.tests);
  criteria.forEach((c, i) => {
    c.status = statuses[i];
  });
  const notMet = criteria.filter((c) => c.status === "not_met");
  const ours = (review.bugs || []).filter((b) => b.introduced !== false);
  const serious = ours.filter((b) => ["critical", "high"].includes(b.severity));
  const minor = ours.length - serious.length;
  const preExisting =
    (review.bugs || []).length - ours.length +
    review.tests.filter((t) => t.triage === "pre_existing").length;
  const plus = preExisting
    ? ` ${preExisting} bugs that were already there before this PR are listed to open separately.`
    : "";
  // Anything not actually checked keeps the verdict out of "pass": saying a
  // criterion passed when nobody checked it is the one thing a review must
  // never do.
  const open = criteria.filter((c) => ["blocked", "untested", "manual"].includes(c.status));
  const base = verdictFor(review.tests, review.questions.filter((q) => !q.answer), errors);

  if (notMet.length) {
    return {
      verdict: "fail",
      reason: `${notMet.length} of ${criteria.length} acceptance criteria not met. ${base.reason}${plus}`,
    };
  }
  if (serious.length) {
    return {
      verdict: "fail",
      reason: `This PR introduced ${serious.length} critical or high bugs. ${base.reason}${plus}`,
    };
  }
  if (base.verdict === "fail") return { ...base, reason: base.reason + plus };
  if (minor) {
    return {
      verdict: "review",
      reason: `This PR introduced ${minor} medium or low bugs to look at. ${base.reason}${plus}`,
    };
  }
  if (!criteria.length) {
    return {
      verdict: "review",
      reason:
        "The PR states no acceptance criteria, so it can't be validated against the ticket; " +
        `only what the code changed was tested. ${base.reason}${plus}`,
    };
  }
  if (open.length) {
    return {
      verdict: "review",
      reason: `${criteria.length - open.length} of ${criteria.length} acceptance criteria met; ${open.length} still need data or a person. ${base.reason}${plus}`,
    };
  }
  if (base.verdict === "review") return { ...base, reason: base.reason + plus };
  return {
    verdict: "pass",
    reason: `All ${criteria.length} acceptance criteria met. ${base.reason}${plus}`,
  };
}

const VERDICT_LABEL = { pass: "✅ Passes", fail: "❌ Does not pass", review: "⚠️ Needs review" };

/** The comment Olivia leaves on the pull request. */
function commentBody(review) {
  const byType = {};
  for (const t of review.tests.filter((x) => !x.blocked)) {
    const row = (byType[t.type] = byType[t.type] || { passed: 0, failed: 0 });
    t.passed ? row.passed++ : row.failed++;
  }
  let md = `## Olivia MCP QA review: ${VERDICT_LABEL[review.verdict]}\n\n${review.verdictReason}\n\n`;
  const marks = { met: "✅", not_met: "❌", blocked: "🚫", untested: "⚪", manual: "👤" };
  if (review.criteria?.length) {
    md += "### Acceptance criteria\n\n";
    for (const c of review.criteria) md += `- ${marks[c.status] || "⚪"} ${c.text}\n`;
    md += "\n";
  }
  md += "| Type | Passed | Failed |\n|---|---|---|\n";
  for (const type of PrReview.TEST_TYPES) {
    if (byType[type]) md += `| ${type} | ${byType[type].passed} | ${byType[type].failed} |\n`;
  }
  const blocked = review.tests.filter((t) => t.blocked);
  if (blocked.length) {
    md += `\n### Blocked, waiting for data (${blocked.length})\n\n`;
    for (const t of blocked.slice(0, 10)) md += `- **${t.tool || t.endpoint}**, ${t.name}: needs ${t.needs}\n`;
  }
  const failed = review.tests
    .filter((t) => !t.passed && !t.blocked && t.triage !== "pre_existing")
    .slice(0, 10);
  if (failed.length) {
    md += "\n### Failed\n\n";
    for (const t of failed) md += `- **${t.tool || t.endpoint}**, ${t.name}: ${t.reason}\n`;
  }
  const ours = (review.bugs || []).filter((b) => b.introduced !== false);
  const old = (review.bugs || []).filter((b) => b.introduced === false);
  if (ours.length) {
    md += `\n### Bugs introduced by this PR (${ours.length})\n\n`;
    for (const b of ours.slice(0, 15)) md += `- **${b.severity}** · ${b.endpoint}: ${b.title}\n`;
  }
  if (old.length) {
    md += `\n### Bugs that were already there (${old.length}), to open separately\n\n`;
    for (const b of old.slice(0, 15)) md += `- **${b.severity}** · ${b.endpoint}: ${b.title}\n`;
  }
  if (review.questions.length) {
    md += "\n### Questions for the team\n\n";
    for (const q of review.questions) md += `- ${q.text} (${q.endpoint})\n`;
  }
  const base = (process.env.FRONTEND_URL || "").replace(/\/+$/, "");
  if (base) md += `\n[Full evidence and answers in Olivia](${base}/pr-reviews/${review._id})\n`;
  md += "\n_Olivia's verdict is advice; the decision is yours._";
  return md;
}

/**
 * Review one merged PR against an MCP project's live server.
 *
 * @param watcher          the MCP watcher that fired
 * @param installationId   to read the PR from GitHub
 * @param files            the PR's files (already fetched by the watcher)
 * @param liveTools        the tools read from the server after the deploy
 */
async function reviewPullRequest({
  watcher,
  installationId,
  prNumber,
  prTitle = "",
  files,
  // The tools the diff says this PR added or changed: [{ name, change }].
  changed = [],
  liveTools = null,
  anthropicClient = null,
}) {
  const review = await PrReview.create({
    companyId: watcher.companyId,
    watcherId: watcher._id,
    surface: "mcp",
    mcpProjectId: watcher.mcpProjectId,
    owner: watcher.owner,
    repo: watcher.repo,
    branch: watcher.branch || "",
    prNumber,
    prTitle,
  });

  try {
    const project = await McpProject.findOne({
      _id: watcher.mcpProjectId,
      companyId: watcher.companyId,
    });
    if (!project) {
      review.verdict = "review";
      review.verdictReason = "Not reviewed: the MCP project was deleted.";
      review.status = "done";
      await review.save();
      return review;
    }

    // Never the project's own URL: that is the server the team watches, and
    // these tests invoke tools with real arguments and try to break them. The
    // API side refuses the same way, for the same reason.
    const reviewUrl = String(watcher.reviewServerUrl || "").trim();
    if (!/^https?:\/\//i.test(reviewUrl)) {
      review.verdict = "review";
      review.verdictReason =
        "Not reviewed: set the URL of the MCP server this branch deploys to on " +
        "the watcher. Olivia never sends these tests to the project's own server.";
      review.status = "done";
      await review.save();
      return review;
    }

    const client = aiUsage.tag(anthropicClient || getAnthropic(), {
      action: "mcp_pr_review",
      surface: "mcp",
      projectId: project._id,
    });
    const errors = [];
    // The diff, as text, for the prompts that need to see the change itself.
    const diffText = prDiff.buildDiffText(files || []);
    // Business rules are the team's, kept per repo: the MCP server and the API
    // in the same repo share them.
    const scope = { owner: watcher.owner, repo: watcher.repo };

    // What the ticket asked for.
    try {
      const pr = await fetchPullRequest(installationId, watcher.owner, watcher.repo, prNumber);
      review.prTitle = pr.title || review.prTitle;
      review.prBody = (pr.body || "").slice(0, 20000);
    } catch (err) {
      errors.push(`couldn't read the PR description: ${err.message}`);
    }

    // The tools as the server has them now — the watcher already read them, so
    // this doesn't ask the server twice.
    const tools =
      liveTools ||
      (await McpTool.find({ projectId: project._id, companyId: watcher.companyId })
        .select("name description inputSchema outputSchema")
        .lean());

    review.criteria = await extractCriteria({
      title: review.prTitle,
      body: review.prBody,
      toolNames: tools.map((t) => t.name),
      client,
    }).catch((err) => {
      errors.push(`couldn't read the acceptance criteria: ${err.message}`);
      return [];
    });

    // The criteria become proposed business rules, for later PRs to keep.
    await businessRules
      .proposeFromCriteria({
        companyId: watcher.companyId,
        scope,
        criteria: review.criteria,
        prNumber,
        anthropicClient: client,
      })
      .catch((err) => console.error("[mcp-pr-review] couldn't propose rules:", err.message));

    // A PR that states no criteria is NOT the end of the review: what the code
    // changed still gets tested, and the verdict says the ticket itself couldn't
    // be validated.
    const plan = review.criteria.length
      ? await planSteps({
          criteria: review.criteria,
          tools,
          prBody: review.prBody,
          client,
        }).catch((err) => {
          errors.push(`couldn't plan the checks: ${err.message}`);
          return [];
        })
      : [];

    // The project's transport and auth, pointed at the review's server.
    const config = { ...project.config, url: reviewUrl };
    const captured = {};

    // In order: a criterion may depend on the state the previous one left.
    for (const entry of plan) {
      const index = entry.criterion - 1;
      const criterion = review.criteria[index];
      if (!criterion) continue;

      if (!entry.steps.length) {
        criterion.status = "blocked";
        review.tests.push({
          type: "functional",
          criterion: index,
          name: `Criterion ${entry.criterion}`,
          covers: criterion.text,
          blocked: true,
          needs: entry.blocked || "Olivia couldn't work out how to check this one.",
        });
        continue;
      }

      let allPassed = true;
      let blocked = false;

      for (const step of entry.steps) {
        const args = fillRefs(step.args, captured);
        if (hasUnfilledRef(args)) {
          blocked = true;
          review.tests.push({
            type: "functional",
            criterion: index,
            endpoint: step.tool,
            tool: step.tool,
            name: `${step.tool} — ${criterion.text}`.slice(0, 160),
            covers: criterion.text,
            blocked: true,
            needs:
              "A value an earlier step was supposed to produce never arrived, so this " +
              "invocation would have run with a placeholder.",
            args: secrets.redact(args).value,
          });
          break;
        }

        let invocation;
        try {
          invocation = await mcpLab.invokeTool({
            config,
            toolName: step.tool,
            args,
            saveTrace: false,
            companyId: watcher.companyId,
            userId: watcher.userId,
          });
        } catch (err) {
          allPassed = false;
          review.tests.push({
            type: "functional",
            criterion: index,
            endpoint: step.tool,
            tool: step.tool,
            name: `${step.tool} — ${criterion.text}`.slice(0, 160),
            covers: criterion.text,
            passed: false,
            isError: true,
            unreachable: true,
            args: secrets.redact(args).value,
            result: { error: err.message },
            reason: `The tool could not be invoked: ${err.message}`,
          });
          break;
        }

        const response = invocation.toolResponse;
        const isError =
          invocation.status === "error" || response?.isError === true;
        // Two versions on purpose. `rawText` never leaves this loop: the plan
        // captures ids (and sometimes a session token) from it to feed the next
        // step, and masking it first would break a legitimate flow. `text` is
        // the masked copy — the only one that is judged, stored or shown.
        const rawText = resultText(response);
        const safeResult = secrets.redactText(rawText);
        const text = safeResult.value;
        const safeStepArgs = secrets.redact(args);
        // A step whose assertions nobody could judge is unproven, not passed:
        // `[].every()` is true, so an empty verdict list would mark a step green
        // on a judge failure — or on a step the planner left with nothing to
        // check. Both have to read as "not proven".
        let judgeError = "";
        const verdicts = await judge({
          tool: step.tool,
          args,
          result: text,
          assertions: step.assertions,
          client,
        }).catch((err) => {
          judgeError = err.message || String(err);
          return [];
        });

        const unproven = judgeError
          ? `The result could not be judged: ${judgeError}`
          : verdicts.length === 0
            ? "The plan gave this invocation nothing to check, so it proves nothing."
            : "";

        const passed = !isError && !unproven && verdicts.every((v) => v.passed);
        if (!passed) allPassed = false;

        review.tests.push({
          type: "functional",
          criterion: index,
          endpoint: step.tool,
          tool: step.tool,
          name: `${step.tool} — ${criterion.text}`.slice(0, 160),
          covers: criterion.text,
          assertions: step.assertions,
          passed,
          isError,
          args: safeStepArgs.value,
          redacted: safeStepArgs.redacted || safeResult.redacted,
          result: text,
          reason: isError
            ? "The tool returned an error."
            : unproven ||
              verdicts
                .filter((v) => !v.passed)
                .map((v) => `${v.assertion}: ${v.reason}`)
                .join(" · "),
        });

        // Values later steps (and later criteria) refer to.
        if (step.capture && !isError) {
          let parsedResult = null;
          try {
            parsedResult = JSON.parse(rawText);
          } catch (_) {
            /* not JSON: nothing to capture from */
          }
          for (const [name, path] of Object.entries(step.capture)) {
            const value = readPath(parsedResult, path);
            if (value !== undefined) captured[name] = value;
          }
        }

        if (isError) break;
      }

      criterion.status = blocked ? "blocked" : allPassed ? "met" : "not_met";
    }

    // Beyond the ticket: try to break what the PR touched. The tools the diff
    // flagged, plus any tool a criterion is about even if the diff missed it.
    const toolByName = new Map(tools.map((t) => [t.name, t]));
    const toProbe = [];
    const seen = new Set();
    for (const c of changed || []) {
      const tool = toolByName.get(c.name);
      if (!tool || seen.has(c.name)) continue;
      seen.add(c.name);
      toProbe.push({ tool, change: c.change || "new tool" });
    }
    for (const c of review.criteria) {
      for (const name of c.endpoints || []) {
        if (seen.has(name) || !toolByName.has(name)) continue;
        seen.add(name);
        toProbe.push({
          tool: toolByName.get(name),
          change: "named by an acceptance criterion",
        });
      }
    }

    const allToolNames = tools.map((t) => t.name);
    for (const { tool, change } of toProbe.slice(0, MAX_TOOLS)) {
      try {
        const probed = await probeTool({
          tool,
          allToolNames,
          change,
          diffText,
          criteria: review.criteria,
          config,
          scope,
          companyId: watcher.companyId,
          userId: watcher.userId,
          client,
        });
        review.tests.push(...probed.tests);
        review.questions.push(...probed.questions);
      } catch (err) {
        errors.push(`${tool.name}: ${err.message}`);
        continue;
      }

      // Then the same bug hunter the MCP side already uses, on this tool.
      try {
        // Real ids from past traces, so a happy path isn't judged on an invented
        // one. Required here, not at the top: the watcher requires this file, so
        // a top-level require would be a cycle and hand back an empty module.
        const knownArgs = await require("./mcpWatcherService.js")
          .harvestKnownArgs({ projectId: project._id, companyId: watcher.companyId, tool })
          .catch(() => ({}));
        const hunt = await mcpQa.runQa({
          config,
          projectId: project._id,
          toolName: tool.name,
          sampleArgsByTool: { [tool.name]: knownArgs },
          maxCasesPerTool: 3,
          save: false,
          userId: watcher.userId,
          companyId: watcher.companyId,
          anthropicClient,
        });
        for (const bug of hunt.bugs || []) {
          review.bugs.push({
            endpoint: bug.toolName || tool.name,
            severity: bug.severity || "medium",
            category: bug.category || "",
            title: bug.title || bug.testCaseName || tool.name,
            description: bug.description || "",
            testCaseName: bug.testCaseName || "",
            // Same rule as the tests: a bug report is evidence that gets
            // stored and read, so it carries no credentials either.
            request: {
              tool: bug.toolName || tool.name,
              args: secrets.redact(bug.args || {}).value,
            },
            response: { result: secrets.redact(bug.response ?? null).value },
          });
        }
        // Data it needed and couldn't find becomes a question, not a guess.
        for (const r of hunt.results || []) {
          if (r.verdict !== "warn" || !/needs data/i.test(r.reasoning || "")) continue;
          addQuestion(
            review,
            `I need a real id to test ${r.toolName || tool.name} properly. ` +
              "Tell me one in the chat and I'll offer to save it for next time.",
            r.toolName || tool.name
          );
        }
      } catch (err) {
        errors.push(`bug hunter on ${tool.name}: ${err.message}`);
      }
    }

    try {
      await triageFindings({ review, diffText, client });
    } catch (err) {
      // Without triage the findings are reported as they are.
      console.error("[mcp-pr-review] triage failed:", err.message);
    }

    const { verdict, reason } = verdictForReview(review, errors);
    review.verdict = verdict;
    review.verdictReason =
      reason +
      (toProbe.length > MAX_TOOLS
        ? ` Only the first ${MAX_TOOLS} of ${toProbe.length} tools were reviewed.`
        : "") +
      (errors.length ? ` Not checked: ${errors.join("; ")}` : "");
    review.error = errors.join("; ");
    review.status = "done";
    await review.save();

    try {
      const octokit = await getOctokit(installationId);
      const { data } = await octokit.request(
        "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
        {
          owner: watcher.owner,
          repo: watcher.repo,
          issue_number: prNumber,
          body: commentBody(review),
        }
      );
      review.commentUrl = data?.html_url || "";
      await review.save();
    } catch (err) {
      // The review is saved and readable in Olivia; only the comment is lost.
      console.error("[mcp-pr-review] could not comment on the PR:", err.message);
    }
    return review;
  } catch (err) {
    review.status = "failed";
    review.error = err.message || String(err);
    review.verdict = "review";
    review.verdictReason = "The review failed before it could finish.";
    await review.save().catch(() => {});
    return review;
  }
}

module.exports = {
  reviewPullRequest,
  getAnthropic,
  extractCriteria,
  planSteps,
  probeTool,
  runToolCase,
  triageFindings,
  criteriaStatus,
  verdictFor,
  verdictForReview,
  commentBody,
  fillRefs,
  readPath,
  MAX_CRITERIA,
};
