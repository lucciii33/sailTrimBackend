const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/authMiddleware");
const { requireBudget } = require("../middleware/budgetMiddleware");
const mongoose = require("mongoose");
const PrReview = require("../model/PrReviewModel");
const c = require("../controllers/prReviewController");

// Which half of the product this review belongs to. A workspace on the MCP-only
// plan reviews MCP PRs, and charging that to the API budget it never bought
// would refuse work it paid for.
const reviewSurface = async (req) => {
  if (!mongoose.isValidObjectId(req.params.id)) return null;
  const review = await PrReview.findOne({
    _id: req.params.id,
    companyId: req.user?.companyId,
  })
    .select("surface")
    .lean();
  return review?.surface === "mcp" ? "mcp" : "api";
};

// Olivia's QA reviews of merged pull requests.
router.get("/", protect, c.listReviews);
router.get("/:id", protect, c.getReview);
router.post("/:id/questions/:questionId/answer", protect, c.answerQuestion);
router.patch("/:id/decision", protect, c.decide);
router.post("/:id/chat", protect, requireBudget(reviewSurface), c.chat);
router.post("/:id/actions/:actionId", protect, c.resolveAction);
router.post("/:id/regression", protect, requireBudget(reviewSurface), c.createRegression);

module.exports = router;
