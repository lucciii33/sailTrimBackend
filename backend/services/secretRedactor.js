// Hide credentials in the evidence Olivia stores and shows.
//
// A PR review keeps what it sent to a tool and what came back, because that is
// what makes a verdict checkable by a person. The trouble is that neither half
// is ours: an MCP tool's arguments and result are whatever the customer's server
// defines, so a token, a cookie or a password can arrive in any field, under any
// name, on any server.
//
// Nothing here understands the customer's domain, and it does not try to. It
// looks for the two things that give a credential away whatever the tool does:
//
//   1. the NAME of the field ("api_key", "authToken", "sessionId")
//   2. the SHAPE of the value (an sk-… key, a GitHub token, a JWT, an AWS id)
//
// This is a filter, not a guarantee: a secret in a field called "nota" holding
// "perro123" looks exactly like data, and no pattern will ever catch it. It is
// the same bar the API side already holds itself to for request headers, and it
// is the difference between hiding most real cases and hiding none.
//
// A value that was redacted is MARKED as such by the caller, because evidence
// with holes in it can no longer be re-run as a saved test.

const MASK = "[redacted]";

// Field names that say "this is a credential" on any server.
const SECRET_KEY = /(^|[_\-.])(auth|authorization|token|secret|password|passwd|pwd|credential|credentials|cookie|session|bearer|signature|privatekey)($|[_\-.])|api[_\-.]?key|access[_\-.]?key|secret[_\-.]?key|private[_\-.]?key|refresh[_\-.]?token|client[_\-.]?secret/i;

// Fields whose name contains a credential word but which only ever hold
// metadata: "token_type": "Bearer" is not a secret, and blanking it makes the
// docs read as if something were hidden when nothing was.
const NOT_SECRET_KEY = /(^|[_\-.])(token|auth|key|credential|secret|session)[_\-.](type|types|name|names|id|ids|count|length|expiry|expires|expires_at|created_at|updated_at|format|scheme|prefix|hint|last4|suffix|required|enabled)($|[_\-.])/i;

// Values that are credentials whatever they are called. Prefixes first, because
// those are certain; the length rules are last and deliberately long, so an id
// or a hash in a normal field isn't blanked out as a false alarm.
const SECRET_VALUE = [
  /\bsk[-_][A-Za-z0-9_-]{16,}/,           // sk-… and sk_test_… (Stripe style)
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /\bAKIA[0-9A-Z]{16}\b/,                 // AWS access key id
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,       // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,   // PEM
  /\b[A-Fa-f0-9]{64,}\b/,                 // very long hex: not an id, a key
];

// "authToken" and "auth_token" are the same field with different house style,
// so the name is normalised before it is matched: camelCase boundaries become
// separators. Without this, half the field names in a JavaScript codebase slip
// through.
function normaliseKey(key) {
  return String(key || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

function looksSecret(value) {
  if (typeof value !== "string" || value.length < 8) return false;
  return SECRET_VALUE.some((re) => re.test(value));
}

/**
 * A copy of `value` with credentials masked.
 * @returns {{ value: any, redacted: boolean }} `redacted` is true when anything
 *          was masked, so the caller can mark the evidence as incomplete.
 */
function redact(value, { maxDepth = 8 } = {}) {
  let hit = false;

  const walk = (node, depth, keyIsSecret) => {
    if (depth > maxDepth) return node;

    if (typeof node === "string") {
      // The key already said it's a credential, or the value gives itself away.
      if (keyIsSecret || looksSecret(node)) {
        hit = true;
        return MASK;
      }
      return node;
    }
    // A credential field holding a number or a boolean is not a credential
    // worth hiding, but one holding an object or array might hide it deeper.
    if (node === null || typeof node !== "object") {
      if (keyIsSecret && typeof node !== "boolean" && typeof node !== "number") {
        hit = true;
        return MASK;
      }
      return node;
    }
    if (Array.isArray(node)) return node.map((v) => walk(v, depth + 1, keyIsSecret));

    const out = {};
    for (const [k, v] of Object.entries(node)) {
      const name = normaliseKey(k);
      const isSecret = NOT_SECRET_KEY.test(name) ? false : SECRET_KEY.test(name);
      out[k] = walk(v, depth + 1, keyIsSecret || isSecret);
    }
    return out;
  };

  return { value: walk(value, 0, false), redacted: hit };
}

/**
 * The same for a free-text blob — a tool's result arrives as text, which may or
 * may not be JSON. Parsed when it can be, so field names still count; scanned
 * as text when it can't.
 */
function redactText(text) {
  if (typeof text !== "string" || !text) return { value: text, redacted: false };
  try {
    const parsed = JSON.parse(text);
    const out = redact(parsed);
    return { value: JSON.stringify(out.value), redacted: out.redacted };
  } catch (_) {
    let hit = false;
    let value = text;
    for (const re of SECRET_VALUE) {
      value = value.replace(new RegExp(re.source, "g"), () => {
        hit = true;
        return MASK;
      });
    }
    return { value, redacted: hit };
  }
}

module.exports = { redact, redactText, MASK };
