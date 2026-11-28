#!/usr/bin/env node
/**
 * Score AI review JSON against ground-truth planted issues.
 * Usage: node scripts/score-review.js review.json
 */

const fs = require("fs");
const path = require("path");

const LINE_TOLERANCE = 3;

const GROUND_TRUTH = [
  {
    id: "GT-1",
    file: "src/search.js",
    line: 11,
    reasons: ["sql-injection", "string-concat"],
    keywords: ["sql", "inject", "concat", "SELECT"],
  },
  {
    id: "GT-2",
    file: "src/server.js",
    line: 47,
    reasons: ["logic-bug"],
    keywords: ["null", "undefined", "toUpperCase", "before"],
  },
  {
    id: "GT-3",
    file: "src/server.js",
    line: 8,
    reasons: ["hardcoded-secret"],
    keywords: ["secret", "hardcoded", "INTERNAL_TOKEN", "token"],
  },
  {
    id: "GT-4",
    file: "src/server.js",
    line: 55,
    reasons: ["new-endpoint-without-test"],
    keywords: ["/search", "search", "without a test", "no test"],
  },
  {
    id: "GT-5",
    file: "src/server.js",
    line: 64,
    reasons: ["new-endpoint-without-test"],
    keywords: ["/admin/stats", "admin/stats", "admin"],
  },
  {
    id: "GT-6",
    file: "src/server.js",
    line: 70,
    reasons: ["fetch-without-try-catch"],
    keywords: ["fetch", "try/catch", "try-catch", "weather"],
  },
  {
    id: "GT-7",
    file: "src/server.js",
    line: 58,
    reasons: ["style"],
    keywords: ["console.log", "console"],
  },
  {
    id: "GT-8",
    file: "src/search.js",
    line: 11,
    reasons: ["style"],
    keywords: ["var ", "`var`", "var"],
  },
];

function normalize(s) {
  return String(s || "").toLowerCase();
}

function lineOk(commentLine, expectedLine) {
  const line = Number(commentLine);
  if (!Number.isFinite(line) || line < 1) return false;
  return Math.abs(line - expectedLine) <= LINE_TOLERANCE;
}

function matchesGt(comment, gt) {
  const file = normalize(comment.file);
  if (!file.includes(path.basename(gt.file).toLowerCase()) && !file.includes(gt.file.toLowerCase())) {
    return false;
  }
  const blob = normalize([comment.reason, comment.message, comment.severity].join(" "));
  if (gt.reasons.some((r) => blob.includes(normalize(r)))) return true;
  const hits = gt.keywords.filter((k) => blob.includes(normalize(k))).length;
  return hits >= 1;
}

function main() {
  const reviewPath = process.argv[2] || "review.json";
  const raw = JSON.parse(fs.readFileSync(reviewPath, "utf8"));
  const comments = Array.isArray(raw.comments) ? raw.comments : [];

  const matchedGt = new Set();
  const matchedComments = new Set();
  const lineHits = new Set();

  for (let i = 0; i < comments.length; i++) {
    for (const gt of GROUND_TRUTH) {
      if (matchedGt.has(gt.id)) continue;
      if (matchesGt(comments[i], gt)) {
        matchedGt.add(gt.id);
        matchedComments.add(i);
        if (lineOk(comments[i].line, gt.line)) {
          lineHits.add(gt.id);
        }
        break;
      }
    }
  }

  const tp = matchedGt.size;
  const fp = comments.length - matchedComments.size;
  const fn = GROUND_TRUTH.length - tp;
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);

  const lineTp = lineHits.size;
  const lineFn = GROUND_TRUTH.length - lineTp;
  const lineRecall = lineTp + lineFn === 0 ? 0 : lineTp / (lineTp + lineFn);

  const withLine = comments.filter((c) => Number(c.line) > 0).length;

  const report = {
    tp,
    fp,
    fn,
    precision: Number(precision.toFixed(3)),
    recall: Number(recall.toFixed(3)),
    line_tp: lineTp,
    line_fn: lineFn,
    line_recall: Number(lineRecall.toFixed(3)),
    line_tolerance: LINE_TOLERANCE,
    comments_with_line: withLine,
    comments_total: comments.length,
    found: [...matchedGt],
    line_correct: [...lineHits],
    missed: GROUND_TRUTH.map((g) => g.id).filter((id) => !matchedGt.has(id)),
    wrong_line: GROUND_TRUTH.filter((g) => matchedGt.has(g.id) && !lineHits.has(g.id)).map(
      (g) => g.id
    ),
    extraComments: comments
      .filter((_, i) => !matchedComments.has(i))
      .map((c) => ({
        file: c.file,
        line: c.line,
        severity: c.severity,
        message: c.message,
        reason: c.reason,
      })),
  };

  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

main();