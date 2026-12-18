import ts from "typescript";

const FUNCTIONAL = [
  /^\/\/\/\s*<reference\b/,
  /@ts-(?:ignore|expect-error|nocheck)\b/,
  /\beslint-(?:disable|enable)(?:-next-line|-line)?\b/,
  /\bNOSONAR\b/,
  /\b(?:istanbul|c8|v8)\s+ignore\b/,
  /\bStryker\s+disable/,
  /\bSPDX-License-Identifier\b/,
  /\b(?:MIT|Apache-2\.0|GPL|BSD|ISC)\b[^\n]*\bLicense\b/,
  /^\s*\/\*\s*(?:global|exported)\b/,
];

export function isFunctionalComment(text) {
  return FUNCTIONAL.some((pattern) => pattern.test(text));
}

function scriptKindFor(filePath) {
  if (/\.(?:tsx|jsx)$/.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.[cm]?js$/.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parse(text, filePath) {
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));
  const full = source.getFullText();
  const ranges = new Map();
  const remember = (comment) => {
    ranges.set(`${comment.pos}:${comment.end}`, comment);
  };
  for (const comment of ts.getLeadingCommentRanges(full, 0) ?? []) remember(comment);
  const visit = (node) => {
    for (const child of node.getChildren(source)) {
      for (const comment of ts.getLeadingCommentRanges(full, child.pos) ?? []) remember(comment);
      for (const comment of ts.getTrailingCommentRanges(full, child.end) ?? []) remember(comment);
      visit(child);
    }
  };
  visit(source);
  return { source, full, ranges: [...ranges.values()].sort((left, right) => left.pos - right.pos) };
}

/** Every comment in the file, including functional directives such as eslint-disable. */
export function scanRawComments(text, filePath = "input.ts") {
  const { source, full, ranges } = parse(text, filePath);
  return ranges.map((comment) => ({
    file: filePath,
    line: source.getLineAndCharacterOfPosition(comment.pos).line + 1,
    endLine: source.getLineAndCharacterOfPosition(comment.end).line + 1,
    raw: full.slice(comment.pos, comment.end),
  }));
}

export function scanComments(text, filePath = "input.ts") {
  return scanRawComments(text, filePath).filter((comment) => !isFunctionalComment(comment.raw));
}

export function blankComments(text, filePath = "input.ts") {
  const { full, ranges } = parse(text, filePath);
  let result = "";
  let cursor = 0;
  for (const comment of ranges) {
    result += full.slice(cursor, comment.pos) + full.slice(comment.pos, comment.end).replace(/[^\r\n]/g, " ");
    cursor = comment.end;
  }
  return result + full.slice(cursor);
}
