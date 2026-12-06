// Reject the checks that can never fail.
//
// Olivia writes a test's assertions in plain English and, at run time, a model
// judges the response against them. That works — but nothing was checking the
// assertions themselves, and a model asked for tests will sometimes write one
// that is true no matter what the server does: "returns a response", "does not
// crash", "the result has a structure".
//
// A suite full of those runs green forever. The customer reads "100% covered,
// all passing" and ships a bug. For a company that sells QA, a green light that
// proves nothing is worse than no test at all: it is confidence we invented.
//
// So every generated assertion has to answer one question before it is saved:
// is there a response that would make this FAIL? The rules below are the cheap,
// deterministic half of that question — no model call, no cost, same answer
// every time. What they cannot judge is whether the assertion checks the right
// thing; that is what the retry with feedback is for.

// Said of any call that returned at all.
const TAUTOLOGY = [
  /^(the )?(tool|endpoint|api|server|response|result|call)?\s*(returns?|responds?|replies|answers)( a| an| the)?\s*(response|result|value|data|output|something|anything|payload|json|object)?\.?$/i,
  /^(it )?(does not|doesn'?t|did not|didn'?t)\s*(crash|throw|fail|error|blow up)/i,
  /^(the )?(call|request|invocation|tool|response)?\s*(is|was)?\s*(successful|success|ok|fine|valid|complete|completed|defined|present)\.?$/i,
  /^(there (is|are) )?no (error|errors|exception|exceptions|failure|failures)\.?$/i,
  /^(it )?works?( (fine|correctly|as expected))?\.?$/i,
  /^(the )?(result|response)\s*(has|is)\s*(a )?(structure|shape|format|type|body)\.?$/i,
  /^(the )?(result|response)\s*is\s*(valid )?json\.?$/i,
  /^(the )?(result|response)\s*(is )?not (null|empty|undefined)\.?$/i,
  /^(it )?(returns|has)\s*(a )?(status|code)\s*2xx\.?$/i,
];

// A check that can fail names something: a value, a field, a relation, or an
// outcome that a server might not produce.
const ANCHOR = [
  /\d/,                                     // a number to compare against
  /["'`][^"'`]+["'`]/,                      // a quoted literal
  /\b\w+[_.]\w+\b/,                         // a_field or a.path
  /\b[a-z]+[A-Z]\w*\b/,                     // aCamelField
  /\b(equals?|equal to|is exactly|exactly|matches?|contains?|includes?|greater|less|lower|higher|more than|fewer|at least|at most|between|before|after|same as|differs?|unchanged|changed|increase[sd]?|decrease[sd]?|went (up|down)|goes (up|down)|rises?|drops?|falls?)\b/i,
  /\b(empty|missing|absent|null|zero|none|one|each|every|all|only|per)\b/i,
  /\b(refus\w+|reject\w+|denie[sd]|forbidden|unauthori[sz]ed|not found|invalid|complain\w*|explain\w*|message|reason)\b/i,
  /\b(id|ids|name|names|status|state|total|count|amount|quantity|stock|price|list|items?|email|date|url|sku|code)\b/i,
];

const MIN_LENGTH = 12;

/** Why this assertion could never fail — or "" when it could. */
function rejectionReason(assertion) {
  const text = String(assertion || "").trim();
  if (text.length < MIN_LENGTH) {
    return "too vague to fail: it says almost nothing";
  }
  if (TAUTOLOGY.some((re) => re.test(text))) {
    return "true of any call that returned at all, so it can never fail";
  }
  if (!ANCHOR.some((re) => re.test(text))) {
    return "names no value, field or relation, so there is no response that would fail it";
  }
  return "";
}

/**
 * Split a case's assertions into the ones worth keeping and the ones that
 * prove nothing.
 */
function auditAssertions(assertions) {
  const kept = [];
  const rejected = [];
  for (const a of Array.isArray(assertions) ? assertions : []) {
    const why = rejectionReason(a);
    if (why) rejected.push({ assertion: String(a), why });
    else kept.push(a);
  }
  return { kept, rejected };
}

/**
 * Audit a whole generated suite. A case left with no real assertion is dropped:
 * it would run green forever and say nothing.
 *
 * @returns {{ cases: any[], rejected: object[], dropped: object[] }}
 */
function auditCases(cases) {
  const out = [];
  const rejected = [];
  const dropped = [];
  for (const c of Array.isArray(cases) ? cases : []) {
    const { kept, rejected: bad } = auditAssertions(c?.assertions);
    for (const b of bad) rejected.push({ ...b, case: c?.name || "" });
    if (!kept.length) {
      dropped.push({ case: c?.name || "(unnamed)", assertions: (c?.assertions || []).length });
      continue;
    }
    out.push({ ...c, assertions: kept });
  }
  return { cases: out, rejected, dropped };
}

/** What to tell the model so the second attempt is better than the first. */
function auditFeedback({ rejected = [], dropped = [] }) {
  if (!rejected.length && !dropped.length) return "";
  const lines = [
    "Your previous attempt contained checks that can never fail, so they prove nothing.",
    "",
  ];
  for (const r of rejected.slice(0, 10)) {
    lines.push(`- "${r.assertion}" — ${r.why}`);
  }
  for (const d of dropped.slice(0, 5)) {
    lines.push(`- the case "${d.case}" had no usable check at all`);
  }
  lines.push(
    "",
    "Rewrite them. Every check must name the specific value, field or relation the",
    "test is about, so that a wrong server would fail it: not \"returns a response\"",
    "but \"stock is 6\", not \"no error\" but \"it refuses and says the quantity is negative\".",
    "Return the same JSON shape."
  );
  return lines.join("\n");
}

module.exports = { auditAssertions, auditCases, auditFeedback, rejectionReason };
