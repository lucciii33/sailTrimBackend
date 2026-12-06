const PrReview = require("../model/PrReviewModel");
const McpToolSuite = require("../model/McpToolSuiteModel.js");
const McpTool = require("../model/McpToolModel.js");
const aiUsage = require("./aiUsageService.js");
const { modelFor } = require("./modelRouter.js");
const assertionAudit = require("./assertionAudit.js");
const { groupForTool } = require("./mcpToolSuiteService.js");
const mcpPrReview = require("./mcpPrReviewService.js");

// A validated MCP PR review becomes regression coverage.
//
// The MCP counterpart of prRegressionService: the tests the review proved by
// invoking the real tools go into each tool's regression suite, and an agent
// adds the cases the review didn't cover. From then on they run like any other
// saved test of that project.
//
// Appends, never replaces: a suite someone wrote by hand keeps everything it
// had, and running this twice doesn't copy the same test again.

const MAX_TOOLS = 8;
const MAX_EXTRA_CASES = 4;

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

// An MCP review's test types map onto the categories the tests page already
// knows. Nothing new to teach the runner.
function categoryFor(test) {
  if (test.expectsError || test.type === "security") return "error_handling";
  if (test.type === "boundary") return "boundary";
  return "happy_path";
}

/** A test the review proved, ready to run again. Null when it can't be reused. */
function caseFromTest(test, prNumber) {
  // Only what actually passed on the real server, and only on its own merits:
  // a test that passed because triage excused it proves nothing to re-run.
  if (!test.passed || test.blocked || test.triage) return null;
  if (!test.tool) return null;
  // Evidence with credentials masked can't become a saved test: its arguments
  // are now "[redacted]", so re-running it would call the tool with that
  // literal string. Better no case than a case that always fails.
  if (test.redacted) return null;
  // An assertion is what makes the case checkable later; without one, re-running
  // it would assert nothing.
  const assertions = (test.assertions || []).map((a) => String(a)).filter(Boolean);
  if (!assertions.length) return null;

  return {
    name: String(test.name || test.tool).slice(0, 160),
    covers: String(test.covers || "").slice(0, 300),
    category: categoryFor(test),
    args: test.args ?? {},
    assertions: assertions.slice(0, 4),
    // The review judged a refusal as the correct answer, so the suite must too.
    expectError: test.isError === true,
    fromPr: prNumber,
    fromReviewTest: test._id,
  };
}

const EXTRA_SYSTEM = `You are extending the REGRESSION suite of one MCP tool after a pull request was reviewed.

You receive the tool's schema, the acceptance criteria of the PR, and the cases the suite ALREADY has. Write only the cases that are MISSING: the contract that must not silently change and that nothing in the list covers yet.

Return STRICT JSON only:
{"cases":[{"name":"short descriptive name","covers":"ONE plain sentence a non-technical QA lead can read","category":"happy_path | missing_required | wrong_type | boundary | error_handling","args":{},"assertions":["plain-English checks on the response"],"expectError":false}]}

Rules:
- At most ${MAX_EXTRA_CASES} cases. Return {"cases":[]} when the suite already covers the contract.
- Never repeat a case that is already in the list, in other words or with other values.
- For a case where the tool SHOULD reject the input, set "expectError": true. The tool erroring is then the PASS.
- Never invent an id. Only use ids that appear in the existing cases or in the criteria.
- Every case needs a "covers" sentence and 1 to 4 assertions.
- Each assertion MUST be decidable from THIS single response alone. Never write checks about stability across runs, performance over time, or anything needing a second call.
- Return only the JSON object.`;

/** Cases the review didn't cover, asked of the model. */
async function suggestMoreCases({ tool, existing, criteria, client }) {
  const resp = await client.messages.create({
    model: modelFor("tests"),
    max_tokens: 4000,
    system: EXTRA_SYSTEM,
    messages: [
      {
        role: "user",
        content:
          `TOOL:\n${JSON.stringify(
            { name: tool.name, description: tool.description, inputSchema: tool.inputSchema },
            null,
            2
          )}\n\n` +
          `ACCEPTANCE CRITERIA OF THE PR:\n${criteria.join("\n") || "(none stated)"}\n\n` +
          `CASES THE SUITE ALREADY HAS:\n${
            JSON.stringify(
              existing.map((c) => ({
                name: c.name,
                category: c.category,
                args: c.args,
                expectError: c.expectError,
              })),
              null,
              2
            ).slice(0, 6000)
          }`,
      },
    ],
  });
  const text = (resp.content || []).map((b) => b.text || "").join("");
  const parsed = (() => {
    try {
      const m = text.match(/\{[\s\S]*\}/);
      return m ? JSON.parse(m[0]) : null;
    } catch (_) {
      return null;
    }
  })();
  // A case whose checks can never fail would run green in the suite forever.
  const audited = assertionAudit.auditCases(
    Array.isArray(parsed?.cases) ? parsed.cases : []
  );
  return audited.cases
    .slice(0, MAX_EXTRA_CASES)
    .map((c) => ({
      name: String(c.name || "").slice(0, 160),
      covers: String(c.covers || "").slice(0, 300),
      category: String(c.category || "happy_path"),
      args: c.args ?? {},
      assertions: (Array.isArray(c.assertions) ? c.assertions : [])
        .map((a) => String(a))
        .filter(Boolean)
        .slice(0, 4),
      expectError: c.expectError === true,
    }))
    .filter((c) => c.name && c.assertions.length);
}

/**
 * Put a reviewed MCP PR's tests into the regression suites of the tools it
 * touched, plus the cases an agent adds.
 */
async function createRegressionFromReview({
  reviewId,
  companyId,
  userId,
  anthropicClient = null,
}) {
  const review = await PrReview.findOne({ _id: reviewId, companyId });
  if (!review) throw httpError(404, "Review not found");
  if (review.status !== "done") throw httpError(409, "The review hasn't finished yet");
  if (review.surface !== "mcp") throw httpError(400, "This is not an MCP review");

  const client = aiUsage.tag(anthropicClient || mcpPrReview.getAnthropic(), {
    action: "mcp_pr_regression",
    surface: "mcp",
    projectId: review.mcpProjectId,
  });

  const names = [
    ...new Set([
      ...review.tests.map((t) => t.tool || t.endpoint),
      ...review.criteria
        .filter((c) => c.testable !== "manual")
        .flatMap((c) => c.endpoints || []),
    ]),
  ]
    .filter(Boolean)
    .slice(0, MAX_TOOLS);

  const rows = [];
  for (const name of names) {
    const row = { endpoint: name, suiteId: null, fromReview: 0, generated: 0, error: "" };
    rows.push(row);

    const tool = await McpTool.findOne({
      projectId: review.mcpProjectId,
      companyId,
      name,
    }).lean();
    if (!tool) {
      row.error = "This tool is no longer on the server, so there's no suite to add it to.";
      continue;
    }

    let suite = await McpToolSuite.findOne({
      projectId: review.mcpProjectId,
      companyId,
      toolName: name,
      kind: "regression",
    });
    if (!suite) {
      suite = new McpToolSuite({
        projectId: review.mcpProjectId,
        toolName: name,
        group: groupForTool(name),
        kind: "regression",
        cases: [],
        userId,
        companyId,
      });
    }

    const already = new Set(suite.cases.map((c) => String(c.fromReviewTest || "")));
    for (const t of review.tests.filter((x) => (x.tool || x.endpoint) === name)) {
      if (already.has(String(t._id))) continue;
      const c = caseFromTest(t, review.prNumber);
      if (!c) continue;
      suite.cases.push(c);
      row.fromReview += 1;
    }

    const criteria = review.criteria
      .filter(
        (c) => c.testable !== "manual" && (!c.endpoints?.length || c.endpoints.includes(name))
      )
      .map((c) => c.text);
    try {
      const more = await suggestMoreCases({
        tool,
        existing: suite.cases,
        criteria,
        client,
      });
      for (const c of more) suite.cases.push({ ...c, fromPr: review.prNumber });
      row.generated = more.length;
    } catch (err) {
      row.error = `Couldn't write extra cases: ${err.message}`;
    }

    await suite.save();
    row.suiteId = suite._id;
  }

  review.regression = rows;
  review.regressionAt = new Date();
  await review.save();
  return review;
}

module.exports = { createRegressionFromReview, caseFromTest, suggestMoreCases };
