const mongoose = require("mongoose");

// Olivia's QA review of one merged pull request: the tests it wrote against
// what changed, what happened when they ran, its verdict, and the questions it
// couldn't answer alone. A person reads it and makes the actual decision.
const TEST_TYPES = ["functional", "business_rule", "boundary", "security", "regression"];
const VERDICTS = ["pass", "fail", "review"];

const testSchema = new mongoose.Schema(
  {
    type: { type: String, enum: TEST_TYPES, default: "functional" },
    // "METHOD /path" on the API side; the tool's name on the MCP side.
    endpoint: String,
    // MCP evidence: an invocation is a tool plus its arguments, not a request
    // with a URL, so it gets its own fields rather than being bent into
    // request/response above.
    tool: { type: String, default: "" },
    args: { type: mongoose.Schema.Types.Mixed, default: null },
    result: { type: mongoose.Schema.Types.Mixed, default: null },
    isError: { type: Boolean, default: false },
    // The call never reached the server (transport error, timeout). Different
    // from isError, which is the tool ANSWERING with an error — often the
    // correct answer. An unreachable call says nothing about the code, so it
    // never counts as a failure.
    unreachable: { type: Boolean, default: false },
    // Credentials were masked in this test's args or result. Kept so the UI can
    // say so, and so the regression never saves a case whose arguments are now
    // "[redacted]" and could not run again.
    redacted: { type: Boolean, default: false },
    name: String,
    covers: String,
    expectedStatus: { type: [Number], default: [] },
    // The checks the test made on the response, so it can become a regression case.
    assertions: { type: [String], default: [] },
    passed: Boolean,
    // Couldn't run: it needs data Olivia doesn't have. Never invented, never
    // counted as a failure.
    blocked: { type: Boolean, default: false },
    needs: { type: String, default: "" },
    // The final triage: why a failure is or isn't the PR's fault.
    //   pre_existing: a real bug the PR didn't introduce; doesn't block it.
    //   olivia_check: Olivia's own check was wrong; the API behaved fine.
    //   environment:  a proxy or firewall answered, not the API.
    triage: { type: String, default: "" },
    triageNote: { type: String, default: "" },
    // Index into the review's criteria this test checks, or null.
    criterion: { type: Number, default: null },
    // Written by the first review, or later in the chat with the agent.
    source: { type: String, enum: ["review", "chat"], default: "review" },
    reason: String,
    // Evidence. Credentials are removed before saving: this is shown in the PR.
    request: {
      method: String,
      url: String,
      headers: mongoose.Schema.Types.Mixed,
      body: mongoose.Schema.Types.Mixed,
    },
    response: {
      status: Number,
      durationMs: Number,
      body: mongoose.Schema.Types.Mixed,
      error: String,
    },
  },
  { _id: true }
);

const questionSchema = new mongoose.Schema(
  {
    text: { type: String, required: true },
    endpoint: { type: String, default: "" },
    answer: { type: String, default: "" },
    answeredBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    answeredAt: { type: Date, default: null },
    // The approved rule the answer became, so the next PR already knows it.
    ruleId: { type: mongoose.Schema.Types.ObjectId, ref: "BusinessRule", default: null },
  },
  { _id: true }
);

// A bug the bug hunter found while trying to break what the PR changed.
const bugSchema = new mongoose.Schema(
  {
    endpoint: String,
    severity: { type: String, default: "medium" },
    category: String,
    title: String,
    description: String,
    testCaseName: String,
    // false: the bug was already there before this PR. Reported so it can be
    // opened on its own, but it doesn't block the ticket.
    introduced: { type: Boolean, default: true },
    triageNote: { type: String, default: "" },
    request: mongoose.Schema.Types.Mixed,
    response: mongoose.Schema.Types.Mixed,
  },
  { _id: true }
);

// One acceptance criterion from the PR, and whether the tests show it is met.
const criterionSchema = new mongoose.Schema(
  {
    text: { type: String, required: true },
    // "METHOD /path" keys it is about.
    endpoints: { type: [String], default: [] },
    // How this criterion can be checked: by calling the API, by invoking MCP
    // tools, or not automatically at all (UI, emails...).
    testable: { type: String, enum: ["api", "mcp", "manual"], default: "api" },
    status: {
      type: String,
      enum: ["met", "not_met", "blocked", "untested", "manual"],
      default: "untested",
    },
  },
  { _id: true }
);

// Something the agent wants to keep, waiting for the user's yes.
const actionSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["save_variable", "save_rule"], required: true },
    key: { type: String, default: "" },
    value: { type: String, default: "" },
    ruleKind: { type: String, default: "rule" },
    ruleText: { type: String, default: "" },
    endpoint: { type: String, default: "" },
    why: { type: String, default: "" },
    status: { type: String, enum: ["pending", "applied", "dismissed"], default: "pending" },
  },
  { _id: true }
);

const chatMessageSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ["user", "agent"], required: true },
    text: { type: String, default: "" },
    at: { type: Date, default: Date.now },
    actions: { type: [actionSchema], default: [] },
  },
  { _id: true }
);

const prReviewSchema = new mongoose.Schema(
  {
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
      index: true,
    },
    watcherId: { type: mongoose.Schema.Types.ObjectId, ref: "ApiWatcher" },
    // Which half of the product was reviewed. The two reviews answer the same
    // question — "does this PR do what it says?" — against different surfaces:
    // HTTP endpoints, or the tools of a live MCP server.
    surface: { type: String, enum: ["api", "mcp"], default: "api" },
    mcpProjectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "McpProject",
      default: null,
    },
    owner: { type: String, required: true },
    repo: { type: String, required: true },
    branch: { type: String, default: "" },
    prNumber: { type: Number, required: true },
    prTitle: { type: String, default: "" },

    status: { type: String, enum: ["running", "done", "failed"], default: "running" },
    error: { type: String, default: "" },
    verdict: { type: String, enum: [...VERDICTS, null], default: null },
    verdictReason: { type: String, default: "" },
    // What the PR was supposed to do, read from its title and description.
    prBody: { type: String, default: "" },
    criteria: { type: [criterionSchema], default: [] },
    // From the bug hunter, run against the dev URL on every reviewed endpoint.
    bugs: { type: [bugSchema], default: [] },
    tests: { type: [testSchema], default: [] },
    questions: { type: [questionSchema], default: [] },
    commentUrl: { type: String, default: "" },
    // The conversation with the agent about this review.
    chat: { type: [chatMessageSchema], default: [] },

    // The person's call, separate from Olivia's verdict.
    decision: { type: String, enum: ["approved", "rejected", null], default: null },
    decisionNote: { type: String, default: "" },
    decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    decidedAt: { type: Date, default: null },

    // The regression suites this review's tests went into, one per endpoint.
    regression: {
      type: [
        new mongoose.Schema(
          {
            endpoint: { type: String, default: "" },
            suiteId: { type: mongoose.Schema.Types.ObjectId, ref: "ApiSuite", default: null },
            // Copied from this review's passed tests.
            fromReview: { type: Number, default: 0 },
            // Written by the agent on top, for what the review didn't cover.
            generated: { type: Number, default: 0 },
            error: { type: String, default: "" },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    regressionAt: { type: Date, default: null },
  },
  { timestamps: true }
);

prReviewSchema.index({ companyId: 1, owner: 1, repo: 1, createdAt: -1 });

module.exports = mongoose.model("PrReview", prReviewSchema);
module.exports.TEST_TYPES = TEST_TYPES;
