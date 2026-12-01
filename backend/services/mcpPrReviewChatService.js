const PrReview = require("../model/PrReviewModel");
const McpWatcher = require("../model/McpWatcherModel");
const McpProject = require("../model/McpProjectModel.js");
const McpTool = require("../model/McpToolModel.js");
const aiUsage = require("./aiUsageService.js");
const { modelFor } = require("./modelRouter.js");
const businessRules = require("./businessRuleService");
const mcpLab = require("./mcpLabService.js");
const mcpPrReview = require("./mcpPrReviewService.js");

// The conversation with the agent inside an MCP PR review.
//
// The MCP counterpart of prReviewChatService, and the same deal: the team tells
// it what it couldn't work out alone ("use order 123", "call create_order first
// then cancel it"); it invokes the real tools, records the tests in the review,
// and answers with what happened. Anything it wants to keep for the next PR (a
// business rule) is only proposed — the user applies it.
//
// There is no "dev URL" to set here: an MCP project IS a server, so the review
// runs against the project the watcher is tied to.

const MAX_TOOL_ROUNDS = 6;
const MAX_HISTORY = 30;
const MAX_TOOLS_IN_CONTEXT = 60;

const TOOLS = [
  {
    name: "run_test",
    description:
      "Invoke one tool of the MCP server and record it in the review as a test of this PR.",
    input_schema: {
      type: "object",
      properties: {
        tool: { type: "string", description: "The tool to invoke, exactly as named on the server" },
        criterion: {
          type: "integer",
          description: "Number of the acceptance criterion this test checks, if any",
        },
        type: {
          type: "string",
          enum: ["functional", "business_rule", "boundary", "security", "regression"],
        },
        name: { type: "string" },
        covers: { type: "string", description: "One sentence: what this proves" },
        args: { type: "object" },
        assertions: { type: "array", items: { type: "string" } },
        expectsError: {
          type: "boolean",
          description: "true when a correct server must REFUSE this call",
        },
      },
      required: ["tool", "type", "name", "args"],
    },
  },
  {
    name: "prepare_data",
    description:
      "Invoke any tool of the server to set up data a test needs (create an order, cancel it, read the current state). It is NOT recorded as a test of the PR. Returns what the tool returned.",
    input_schema: {
      type: "object",
      properties: {
        tool: { type: "string" },
        why: { type: "string", description: "What data this sets up" },
        args: { type: "object" },
      },
      required: ["tool", "args"],
    },
  },
  {
    name: "mark_wrong_data",
    description:
      "A test you ran failed because the data wasn't what you assumed (the user said an order was cancelled and it isn't), not because the PR is wrong. Takes it out of the verdict: it waits for the right data instead.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The exact name of the test you ran" },
        needs: {
          type: "string",
          description: "The data it really needs, e.g. an order in cancelled status",
        },
      },
      required: ["name", "needs"],
    },
  },
  {
    name: "propose_rule",
    description:
      "Propose a business rule learned in this conversation, so future reviews check it. The user decides.",
    input_schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["rule", "permission", "state", "invariant", "known_bug"] },
        text: { type: "string" },
        endpoint: { type: "string", description: "The tool it is about, or \"\" for the whole server" },
      },
      required: ["kind", "text"],
    },
  },
];

const SYSTEM = `You are the senior QA agent that reviewed this pull request on an MCP server. The user is a developer or QA on the team.

Help them finish validating the ticket: when they give you data, a hint or a case to try, invoke the tools with run_test and report what happened, plainly and briefly. When a test was blocked for missing data and they provide it, re-run it. Tie each test to the acceptance criterion it checks.

When the user states how the server should behave, offer it with propose_rule. Never propose secrets.

When a test needs data that doesn't exist yet (a cancelled order), create it yourself with prepare_data using any tool of the server, then run the test with run_test. Check the data really is in the state you need before testing (read it back): the user can be wrong about it.

A failed test counts against the PR. If one of yours failed because the data wasn't in the state you assumed, not because the PR behaves wrongly, call mark_wrong_data on it, then set up the right data and run it again.

An MCP tool reports a refusal as an error, and that is often the CORRECT answer. For a case that must be rejected, set expectsError so a refusal counts as a pass.

Never invent an id. If you still lack something no tool can give you, ask for it. Reply in the user's language.`;

/** What the agent knows about the review, as text. */
function reviewContext(review, tools, reviewedNames, rules) {
  const inReview = tools.filter((t) => reviewedNames.has(t.name));
  const others = tools.filter((t) => !reviewedNames.has(t.name));
  const lines = [
    `PR #${review.prNumber} "${review.prTitle}" on ${review.owner}/${review.repo} (${review.branch}).`,
    `Verdict: ${review.verdict} — ${review.verdictReason}`,
    "",
    "ACCEPTANCE CRITERIA:",
    ...(review.criteria?.length
      ? review.criteria.map((c, i) => `${i}. [${c.status}] ${c.text}`)
      : ["(the PR states none)"]),
    "",
    "TOOLS OF THIS REVIEW:",
    ...(inReview.length
      ? inReview.map((t) => `- ${t.name}: ${t.description || ""} · input: ${JSON.stringify(t.inputSchema || {}).slice(0, 600)}`)
      : ["(none)"]),
    "",
    "OTHER TOOLS ON THIS SERVER (for prepare_data):",
    ...(others.length ? others.map((t) => `- ${t.name}: ${t.description || ""}`) : ["(none)"]),
    "",
    "TESTS SO FAR:",
    ...review.tests.map(
      (t) =>
        `- [${t.blocked ? "BLOCKED" : t.passed ? "PASS" : "FAIL"}] ${t.tool || t.endpoint} · ${t.type} · ${t.name}: ${t.reason || ""}`
    ),
  ];
  if (review.questions.length) {
    lines.push(
      "",
      "OPEN QUESTIONS:",
      ...review.questions.map((q) => `- ${q.text}${q.answer ? ` → answered: ${q.answer}` : ""}`)
    );
  }
  return lines.join("\n") + businessRules.rulesNote(rules);
}

async function chat({ reviewId, companyId, message, anthropicClient = null }) {
  const review = await PrReview.findOne({ _id: reviewId, companyId });
  if (!review) {
    const err = new Error("Review not found");
    err.statusCode = 404;
    throw err;
  }

  // Whose key and whose traces the invocations run under: the watcher's owner,
  // the same as the review itself ran as. There is nobody "logged in" here.
  const watcher = review.watcherId
    ? await McpWatcher.findOne({ _id: review.watcherId, companyId }).lean()
    : null;

  const project = await McpProject.findOne({ _id: review.mcpProjectId, companyId });
  if (!project) {
    const err = new Error("The MCP project of this review no longer exists");
    err.statusCode = 404;
    throw err;
  }
  // The same server the review itself used, never the project's own: the chat
  // invokes tools for real too.
  const reviewUrl = String(watcher?.reviewServerUrl || "").trim();
  if (!/^https?:\/\//i.test(reviewUrl)) {
    const err = new Error(
      "This review's watcher has no server URL set, so there is nothing safe to call."
    );
    err.statusCode = 400;
    throw err;
  }
  const config = { ...project.config, url: reviewUrl };

  // The server's tools as Olivia recorded them. Read from the project, not from
  // the live server: the chat must work even when the server is down, and it
  // says so when a call fails.
  const tools = await McpTool.find({ projectId: project._id, companyId })
    .select("name description inputSchema")
    .limit(MAX_TOOLS_IN_CONTEXT)
    .lean();
  const toolNames = new Set(tools.map((t) => t.name));
  const reviewedNames = new Set(review.tests.map((t) => t.tool || t.endpoint));
  const rules = await businessRules
    .rulesForTool({
      companyId,
      owner: review.owner,
      repo: review.repo,
      toolName: [...reviewedNames][0] || "",
    })
    .catch(() => []);

  review.chat.push({ role: "user", text: String(message).slice(0, 4000) });
  const history = review.chat.slice(-MAX_HISTORY).map((m) => ({
    role: m.role === "agent" ? "assistant" : "user",
    content: m.text || "(no text)",
  }));
  const messages = [
    {
      role: "user",
      content: `REVIEW CONTEXT:\n${reviewContext(review, tools, reviewedNames, rules)}`,
    },
    { role: "assistant", content: "Understood. I have the review in front of me." },
    ...history,
  ];

  const client = aiUsage.tag(anthropicClient || mcpPrReview.getAnthropic(), {
    action: "mcp_pr_review_chat",
    surface: "mcp",
    projectId: project._id,
  });
  const actions = [];
  let reply = "";

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const resp = await client.messages.create({
      model: modelFor("bughunt"),
      max_tokens: 4000,
      system: SYSTEM,
      tools: TOOLS,
      messages,
    });
    const blocks = resp.content || [];
    reply =
      blocks
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim() || reply;
    const calls = blocks.filter((b) => b.type === "tool_use");
    if (!calls.length) break;

    messages.push({ role: "assistant", content: blocks });
    const results = [];
    for (const call of calls) {
      results.push({
        type: "tool_result",
        tool_use_id: call.id,
        content: await runTool(call, {
          review,
          config,
          toolNames,
          companyId,
          userId: watcher?.userId || null,
          client,
          actions,
        }),
      });
    }
    messages.push({ role: "user", content: results });
  }

  review.chat.push({ role: "agent", text: reply || "Done.", actions });
  const { verdict, reason } = mcpPrReview.verdictForReview(review);
  review.verdict = verdict;
  review.verdictReason = reason;
  await review.save();
  return review;
}

async function runTool(call, { review, config, toolNames, companyId, userId, client, actions }) {
  const input = call.input || {};

  if (call.name === "run_test") {
    if (!toolNames.has(input.tool)) {
      return `Can't run: "${input.tool}" is not a tool of this server.`;
    }
    const test = await mcpPrReview.runToolCase({
      c: input,
      toolName: input.tool,
      config,
      client,
      companyId,
      userId,
      source: "chat",
    });
    if (Number.isInteger(input.criterion)) test.criterion = input.criterion;
    review.tests.push(test);
    return JSON.stringify({
      passed: test.passed,
      reason: test.reason,
      isError: test.isError,
      result: test.result,
    }).slice(0, 4000);
  }

  if (call.name === "prepare_data") {
    if (!toolNames.has(input.tool)) {
      return `Can't run: "${input.tool}" is not a tool of this server.`;
    }
    try {
      const invocation = await mcpLab.invokeTool({
        config,
        toolName: input.tool,
        args: input.args || {},
        saveTrace: false,
        companyId,
        userId,
      });
      return JSON.stringify({
        status: invocation.status,
        isError: invocation.toolResponse?.isError === true,
        result: invocation.toolResponse,
      }).slice(0, 4000);
    } catch (err) {
      return `The call failed: ${err.message}`;
    }
  }

  if (call.name === "mark_wrong_data") {
    const name = String(input.name || "");
    const test = [...review.tests]
      .reverse()
      .find((t) => t.source === "chat" && t.name === name && !t.passed && !t.blocked);
    if (!test) return `No failed test of yours named "${name}".`;
    const needs = String(input.needs || "the right data").slice(0, 300);
    test.blocked = true;
    test.needs = needs;
    test.reason = `Blocked: needs ${needs} (the data used wasn't in the state assumed)`;
    return "Done: it no longer counts against the PR.";
  }

  if (call.name === "propose_rule") {
    actions.push({
      kind: "save_rule",
      ruleKind: String(input.kind || "rule"),
      ruleText: String(input.text || "").slice(0, 500),
      endpoint: String(input.endpoint || ""),
    });
    return "Proposed. The user will see a button to save it.";
  }

  return `Unknown tool ${call.name}`;
}

module.exports = { chat };
