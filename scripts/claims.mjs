/**
 * Claims (BRAIN-44 P6): the plain user promises at the top of each feature-map
 * journey file, in a `## Claims` table:
 *
 *   | ID | Claim | Status | Tests |
 *   | SET-1 | An API key typed in settings is never written to data.json. | agreed 2026-12-04 | `test/...#title` |
 *
 * `draft` claims are proposals. `agreed YYYY-MM-DD` claims are the owner's:
 * `check-claims-guard.mjs` blocks a PR that changes one, or a test it cites,
 * unless the PR has the `claims-approved` label.
 */

export const CLAIMS_HEADING = "## Claims";
export const APPROVAL_LABEL = "claims-approved";
const ID = /^[A-Z]+-\d+$/;
const STATUS = /^(draft|agreed (\d{4}-\d{2}-\d{2}))$/;
const REF = /`([A-Za-z0-9_./-]+\.(?:ts|mts|mjs))#([^`]+)`/g;

/** The claim rows of one journey file's text. */
export function parseClaims(text, file) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === CLAIMS_HEADING);
  if (start < 0) return [];
  let end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
  if (end < 0) end = lines.length;
  const claims = [];
  for (let index = start + 1; index < end; index += 1) {
    const line = lines[index].trim();
    if (!line.startsWith("|") || /^\|[\s:|-]+\|$/.test(line)) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells[0] === "ID") continue;
    const [id = "", claim = "", status = "", tests = ""] = cells;
    const refs = [...tests.matchAll(REF)].map((match) => ({ path: match[1], anchor: match[2].trim() }));
    claims.push({ file, line: index + 1, id, claim, status, agreed: status.startsWith("agreed"), tests: refs, testsCell: tests });
  }
  return claims;
}

/**
 * Errors in the claims of all journey files: the format, unique IDs, and the
 * rule that an agreed claim cites at least one test. `checkRef` checks that a
 * cited test file and title exist.
 */
export function checkClaims(claims, checkRef) {
  const errors = [];
  const seen = new Map();
  for (const claim of claims) {
    const where = `${claim.file}:${claim.line}`;
    if (!ID.test(claim.id)) errors.push(`${where}: claim ID "${claim.id}" is not like SET-1`);
    else if (seen.has(claim.id)) errors.push(`${where}: claim ID ${claim.id} is also at ${seen.get(claim.id)}`);
    else seen.set(claim.id, where);
    if (claim.claim.length < 10) errors.push(`${where}: claim ${claim.id} has no text`);
    if (!STATUS.test(claim.status)) errors.push(`${where}: claim ${claim.id} status must be "draft" or "agreed YYYY-MM-DD", got "${claim.status}"`);
    if (claim.tests.length === 0 && claim.testsCell !== "NONE") {
      errors.push(`${where}: claim ${claim.id} cites no test; cite \`path#test title\` or write NONE`);
    }
    if (claim.agreed && claim.tests.length === 0) errors.push(`${where}: agreed claim ${claim.id} needs a test`);
    for (const ref of claim.tests) errors.push(...checkRef(ref, where));
  }
  return errors;
}

/**
 * The source of the test titled `title` in `text`: from the line that opens it
 * to the line that closes it at the same indent. Null when it is not there.
 */
export function testBlock(text, title) {
  const lines = text.split("\n");
  const quoted = [`"${title}"`, `'${title}'`, `\`${title}\``];
  // The title must be the first argument of a test that runs: it(...) or
  // test(...) at the start of the line, not a comment, a skip, or body text.
  const opens = (line) => quoted.some((q) => new RegExp(`^\\s*(?:it|test)(?:\\.only)?\\(\\s*${escapeRegExp(q)}`).test(line));
  const start = lines.findIndex(opens);
  if (start < 0) return null;
  // A one-line test closes on its own line.
  if (/\)\s*;?\s*$/.test(lines[start]) && balanced(lines[start])) return lines[start];
  const indent = lines[start].match(/^\s*/)[0];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith(`${indent}})`) || lines[index].startsWith(`${indent}}, `)) return lines.slice(start, index + 1).join("\n");
  }
  // No closer the guard knows: not findable, so the checker rejects the citation.
  return null;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every bracket opened on the line is closed on it (brackets in strings do not count). */
function balanced(line) {
  let depth = 0;
  const code = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
  for (const char of code) {
    if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
  }
  return depth === 0;
}

const rowKey = (claim) => JSON.stringify([claim.claim, claim.status, claim.testsCell]);

/**
 * What a PR changes that the owner agreed to. Blocking (`violations`): an agreed
 * claim added, edited, or removed, and a test cited by an agreed claim that is
 * gone (deleted or renamed). A cited test that is only edited is a note for the
 * reviewer (`notes`): a changed expected value or a fixture edit is normal, and
 * the reviewer checks that the claim still holds (Factory v3 plan 4.7).
 * `readBase` and `readHead` return a file's text or null.
 */
export function guardResult({ baseClaims, headClaims, readBase, readHead }) {
  const violations = [];
  const notes = [];
  const base = new Map(baseClaims.map((claim) => [claim.id, claim]));
  const head = new Map(headClaims.map((claim) => [claim.id, claim]));
  for (const claim of baseClaims.filter((claim) => claim.agreed)) {
    const now = head.get(claim.id);
    if (!now) violations.push(`agreed claim ${claim.id} was removed`);
    else if (rowKey(now) !== rowKey(claim)) violations.push(`agreed claim ${claim.id} was changed`);
  }
  for (const claim of headClaims.filter((claim) => claim.agreed)) {
    const before = base.get(claim.id);
    if (!before?.agreed) violations.push(`claim ${claim.id} became agreed`);
  }
  const cited = new Map();
  for (const claim of baseClaims.filter((claim) => claim.agreed)) {
    for (const ref of claim.tests) cited.set(`${ref.path}#${ref.anchor}`, { ref, id: claim.id });
  }
  for (const { ref, id } of cited.values()) {
    const before = testBlock(readBase(ref.path) ?? "", ref.anchor);
    const after = testBlock(readHead(ref.path) ?? "", ref.anchor);
    if (before === null) continue; // the base did not have it: nothing agreed to protect
    if (after === null) violations.push(`test "${ref.anchor}" (${ref.path}), cited by agreed claim ${id}, is gone`);
    else if (after !== before) {
      const weaker = weakenedBy(before, after);
      if (weaker.length > 0) violations.push(`test "${ref.anchor}" (${ref.path}), cited by agreed claim ${id}, got weaker: ${weaker.join("; ")}`);
      else notes.push(`test "${ref.anchor}" (${ref.path}), cited by agreed claim ${id}, was edited: check that the claim still holds`);
    }
  }
  return { violations, notes };
}

const WEAK_MATCHER = /\.(?:toBeDefined|toBeTruthy|toBeFalsy|toBeUndefined)\(/g;
const ASSERTION = /\b(?:expect|expectUserSees|assert)\(/g;
const LITERAL = /"(?:[^"\\\n]|\\.)+"|'(?:[^'\\\n]|\\.)+'|`(?:[^`\\\n]|\\.)+`/g;

const count = (text, pattern) => (text.match(pattern) ?? []).length;
/** Quoted literals on the lines that assert something: the values a test pins. */
const pinnedLiterals = (block) => block.split("\n").filter((line) => /\bexpect|\bassert/.test(line)).reduce((total, line) => total + count(line, LITERAL), 0);

/**
 * How an edited test got weaker, as reasons (empty when it did not): fewer
 * assertions, more weak matchers (toBeDefined and the like), or fewer quoted
 * values on assertion lines. Changing an expected value keeps all three, so it
 * stays a note. This is a cheap text check, not a proof: it stops the usual
 * quiet weakening, and the reviewer still reads the note (research escaped 3.4).
 */
export function weakenedBy(before, after) {
  const reasons = [];
  if (count(after, ASSERTION) < count(before, ASSERTION)) reasons.push("an assertion was removed");
  if (count(after, WEAK_MATCHER) > count(before, WEAK_MATCHER)) reasons.push("a strict matcher became toBeDefined/toBeTruthy/toBeFalsy");
  if (pinnedLiterals(after) < pinnedLiterals(before)) reasons.push("an expected value was removed");
  return reasons;
}

/** Only the blocking changes of `guardResult`. */
export function guardViolations(input) {
  return guardResult(input).violations;
}

/** The claim IDs of one text: `| ID-1 |` rows of any feature-map table. */
export function featureClaimIds(text) {
  return [...text.matchAll(/^\| ([A-Z]+-\d+) \|/gm)].map((match) => match[1]);
}

/** The `claims: [...]` arrays of one scenario file's text, as lists of IDs. */
export function scenarioClaimIds(text) {
  return [...text.matchAll(/^\s+claims: \[([^\]]*)\],$/gm)].map((match) => [...(match[1] ?? "").matchAll(/"([^"]+)"/g)].map((id) => id[1]));
}
