const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");
const PrReview = require("../model/PrReviewModel");
const BusinessRule = require("../model/BusinessRuleModel");
const ApiQaConfig = require("../model/ApiQaConfig");
const prReviewChat = require("../services/prReviewChatService");
const mcpPrReviewChat = require("../services/mcpPrReviewChatService");
const prRegression = require("../services/prRegressionService");
const mcpPrRegression = require("../services/mcpPrRegressionService");
const jobs = require("../services/jobService");
const { getUserAnthropicClient } = require("../services/userKeyService");

// Reading Olivia's PR reviews, answering its questions, and recording the
// team's decision. Scoped to the caller's company throughout.

function requireCompany(req, res) {
  if (!req.user.companyId) {
    res.status(400).json({ message: "User has no company" });
    return false;
  }
  return true;
}

async function findOwn(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404).json({ message: "Review not found" });
    return null;
  }
  const review = await PrReview.findOne({ _id: req.params.id, companyId: req.user.companyId });
  if (!review) res.status(404).json({ message: "Review not found" });
  return review;
}

/**
 * GET /api/pr-reviews?owner=&repo=&surface=&mcpProjectId= — newest first,
 * without the evidence.
 *
 * API and MCP reviews live in the same collection, so a page that shows one
 * surface has to say which: an MCP project's reviews carry the same owner/repo
 * as the repo's API reviews, and listing them together would mix two different
 * reports.
 */
const listReviews = asyncHandler(async (req, res) => {
  if (!requireCompany(req, res)) return;
  const filter = { companyId: req.user.companyId };
  if (req.query.owner && req.query.repo) {
    filter.owner = String(req.query.owner);
    filter.repo = String(req.query.repo);
  }
  if (req.query.mcpProjectId) {
    if (!mongoose.isValidObjectId(req.query.mcpProjectId)) return res.json([]);
    filter.mcpProjectId = req.query.mcpProjectId;
    filter.surface = "mcp";
  } else if (req.query.surface === "mcp") {
    filter.surface = "mcp";
  } else if (req.query.surface === "api") {
    // Reviews written before the MCP side existed have no `surface` field.
    filter.$or = [{ surface: "api" }, { surface: { $exists: false } }];
  }
  const list = await PrReview.find(filter)
    .select("-tests.request -tests.response -chat")
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  res.json(list);
});

/** GET /api/pr-reviews/:id — everything, evidence included. */
const getReview = asyncHandler(async (req, res) => {
  if (!requireCompany(req, res)) return;
  const review = await findOwn(req, res);
  if (review) res.json(review);
});

/**
 * POST /api/pr-reviews/:id/questions/:questionId/answer
 * { answer, rule?: { text, kind } } — with `rule`, the answer is also saved as
 * an approved business rule so the next review already knows it.
 */
const answerQuestion = asyncHandler(async (req, res) => {
  if (!requireCompany(req, res)) return;
  const review = await findOwn(req, res);
  if (!review) return;
  const question = review.questions.id(req.params.questionId);
  if (!question) return res.status(404).json({ message: "Question not found" });
  const answer = String(req.body?.answer || "").trim();
  if (!answer) return res.status(400).json({ message: "answer is required" });

  question.answer = answer.slice(0, 1000);
  question.answeredBy = req.user._id;
  question.answeredAt = new Date();

  const ruleText = String(req.body?.rule?.text || "").trim();
  if (ruleText) {
    const rule = await BusinessRule.create({
      companyId: req.user.companyId,
      owner: review.owner,
      repo: review.repo,
      kind: BusinessRule.KINDS.includes(req.body.rule.kind) ? req.body.rule.kind : "rule",
      text: ruleText.slice(0, 500),
      appliesTo: question.endpoint ? [question.endpoint] : [],
      status: "approved",
      source: "user",
      evidence: { prNumber: review.prNumber, files: [], note: `Answer to: ${question.text}`.slice(0, 300) },
      reviewedBy: req.user._id,
      reviewedAt: new Date(),
    });
    question.ruleId = rule._id;
  }
  await review.save();
  res.json(review);
});

/** PATCH /api/pr-reviews/:id/decision { decision: approved|rejected, note } */
const decide = asyncHandler(async (req, res) => {
  if (!requireCompany(req, res)) return;
  const decision = req.body?.decision;
  if (!["approved", "rejected"].includes(decision)) {
    return res.status(400).json({ message: "decision must be approved or rejected" });
  }
  const review = await findOwn(req, res);
  if (!review) return;
  review.decision = decision;
  review.decisionNote = String(req.body?.note || "").slice(0, 1000);
  review.decidedBy = req.user._id;
  review.decidedAt = new Date();
  await review.save();
  res.json(review);
});

/**
 * POST /api/pr-reviews/:id/chat { message } — talk to the agent about this
 * review. An MCP review's agent invokes tools, the API's sends requests, so the
 * review itself decides which one answers.
 */
const chat = asyncHandler(async (req, res) => {
  if (!requireCompany(req, res)) return;
  const review = await findOwn(req, res);
  if (!review) return;
  const message = String(req.body?.message || "").trim();
  if (!message) return res.status(400).json({ message: "message is required" });
  const agent = review.surface === "mcp" ? mcpPrReviewChat : prReviewChat;
  const updated = await agent.chat({
    reviewId: review._id,
    companyId: req.user.companyId,
    message,
  });
  res.json(updated);
});

/**
 * POST /api/pr-reviews/:id/regression
 * The review's passed tests go into each endpoint's regression suite, plus the
 * cases an agent adds. A job: one agent call per endpoint takes a while.
 */
const createRegression = asyncHandler(async (req, res) => {
  if (!requireCompany(req, res)) return;
  const review = await findOwn(req, res);
  if (!review) return;
  if (review.status !== "done") {
    return res.status(409).json({ message: "The review hasn't finished yet" });
  }
  const anthropicClient = await getUserAnthropicClient(req.user._id);
  // An MCP review's tests are tool invocations, so they go into the MCP tool
  // suites, not the API ones.
  const regression = review.surface === "mcp" ? mcpPrRegression : prRegression;
  const job = await jobs.start({
    kind: "pr_regression",
    target: {
      owner: review.owner,
      repo: review.repo,
      label: `Regression from PR #${review.prNumber}`,
    },
    userId: req.user._id,
    companyId: req.user.companyId,
    work: async () => {
      const done = await regression.createRegressionFromReview({
        reviewId: review._id,
        companyId: req.user.companyId,
        userId: req.user._id,
        anthropicClient,
      });
      return { regression: done.regression, regressionAt: done.regressionAt };
    },
  });
  res.status(202).json({ jobId: job._id, status: job.status });
});

/**
 * POST /api/pr-reviews/:id/actions/:actionId { decision: apply|dismiss }
 * Applies what the agent proposed to keep: a repo variable or a business rule.
 */
const resolveAction = asyncHandler(async (req, res) => {
  if (!requireCompany(req, res)) return;
  const decision = req.body?.decision;
  if (!["apply", "dismiss"].includes(decision)) {
    return res.status(400).json({ message: "decision must be apply or dismiss" });
  }
  const review = await findOwn(req, res);
  if (!review) return;
  const action = review.chat
    .flatMap((m) => m.actions || [])
    .find((a) => String(a._id) === req.params.actionId);
  if (!action) return res.status(404).json({ message: "Action not found" });
  if (action.status !== "pending") return res.json(review);

  if (decision === "apply" && action.kind === "save_variable") {
    const config = await ApiQaConfig.findOne({
      companyId: req.user.companyId,
      owner: review.owner,
      repo: review.repo,
    });
    if (!config) {
      return res.status(400).json({ message: "Set up this repo's QA config (URL and auth) first" });
    }
    const rest = (config.variables || []).filter((v) => v.key !== action.key);
    config.variables = [...rest, { key: action.key, value: action.value, secret: false }];
    config.updatedAt = new Date();
    await config.save();
  }
  if (decision === "apply" && action.kind === "save_rule") {
    await BusinessRule.create({
      companyId: req.user.companyId,
      owner: review.owner,
      repo: review.repo,
      kind: BusinessRule.KINDS.includes(action.ruleKind) ? action.ruleKind : "rule",
      text: action.ruleText,
      appliesTo: action.endpoint ? [action.endpoint] : [],
      status: "approved",
      source: "user",
      evidence: { prNumber: review.prNumber, files: [], note: "Agreed in the review chat" },
      reviewedBy: req.user._id,
      reviewedAt: new Date(),
    });
  }
  action.status = decision === "apply" ? "applied" : "dismissed";
  await review.save();
  res.json(review);
});

module.exports = { listReviews, getReview, answerQuestion, decide, chat, resolveAction, createRegression };
