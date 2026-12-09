#!/usr/bin/env node
/**
 * AI code-review for CI: reads a PR diff, calls Gemini, prints markdown for a PR comment.
 * Never throws uncaught — workflow must stay green even on bad model output / timeouts.
 */

const fs = require("fs");
const path = require("path");

const MAX_DIFF_LINES = 800;
const MAX_CHANGED_FILES = 40;
const MODEL_CANDIDATES = (
  process.env.GEMINI_MODEL ||
  "gemini-3.8-flash,gemini-2.5-flash,gemini-flash-latest,gemini-1.5-flash"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS_PER_MODEL = 3;

const BINARY_HINT =
  /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|bz2|xz|7z|rar|exe|dll|so|dylib|bin|wasm|mp[34]|wav|avi|mov|woff2?|ttf|eot|class|o|a|pyc|pickle)$/i;

const IGNORE_PATH =
  /(^|\/)(dist|generated)(\/|$)|(^|\/)[^/]+\.lock$|(^|\/)package-lock\.json$|(^|\/)yarn\.lock$|(^|\/)pnpm-lock\.yaml$/i;

function readFileSafe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function parseDiffFiles(diff) {
  const files = [];
  const re = /^diff --git a\/(.+?) b\/(.+)$/gm;
  let m;
  while ((m = re.exec(diff)) !== null) {
    files.push(m[2]);
  }
  return files;
}

function filterDiff(raw) {
  const chunks = raw.split(/(?=^diff --git )/m).filter(Boolean);
  const kept = [];
  const skipped = [];

  for (const chunk of chunks) {
    const header = chunk.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    if (!header) {
      kept.push(chunk);
      continue;
    }
    const file = header[2];
    if (IGNORE_PATH.test(file) || BINARY_HINT.test(file)) {
      skipped.push(file);
      continue;
    }
    if (/^Binary files /m.test(chunk) || /\nGIT binary patch\n/.test(chunk)) {
      skipped.push(file);
      continue;
    }
    kept.push(chunk);
  }

  return {
    diff: kept.join(""),
    files: parseDiffFiles(kept.join("")),
    skipped,
  };
}

function countLines(text) {
  if (!text) return 0;
  return text.split("\n").length;
}

function writeSkipComment(reason) {
  const body = [
    "## AI Code Review",
    "",
    `⏸ ${reason}`,
    "",
    `_Thresholds: ≤${MAX_DIFF_LINES} lines, ≤${MAX_CHANGED_FILES} files. Justification: keep prompt under ~context budget and avoid noisy mega-PRs._`,
  ].join("\n");
  writeReviewJson({ summary: body, comments: [] });
  process.stdout.write(body + "\n");
}

function formatReviewMarkdown(payload, meta = {}) {
  const lines = ["## AI Code Review", ""];

  if (meta.note) {
    lines.push(`> ${meta.note}`, "");
  }

  const comments = Array.isArray(payload?.comments) ? payload.comments : [];

  if (comments.length === 0) {
    lines.push("Замечаний по чеклисту нет.");
    return lines.join("\n");
  }

  const order = { error: 0, warning: 1, info: 2 };
  const sorted = [...comments].sort(
    (a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9)
  );

  for (const c of sorted) {
    const sev = String(c.severity || "info").toUpperCase();
    const file = c.file || "(unknown)";
    const loc =
      c.line && Number(c.line) > 0 ? `${file}:${c.line}` : file;
    const msg = c.message || "";
    const reason = c.reason ? ` \`${c.reason}\`` : "";
    lines.push(`- **[${sev}]** \`${loc}\`: ${msg}${reason}`);
  }

  lines.push("");
  lines.push("<details><summary>Raw JSON</summary>");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify({ comments: sorted }, null, 2));
  lines.push("```");
  lines.push("</details>");

  return lines.join("\n");
}

function extractJson(text) {
  if (!text || typeof text !== "string") return null;

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();

  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function parseLine(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.floor(n);
}

/**
 * Map: file path -> [{ line, text }] for lines present in the new-file side of the diff.
 */
function parseDiffNewLines(diff) {
  const byFile = new Map();
  const chunks = diff.split(/(?=^diff --git )/m).filter(Boolean);

  for (const chunk of chunks) {
    const header = chunk.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    if (!header) continue;
    const file = header[2];
    let newLine = 0;

    for (const row of chunk.split("\n")) {
      const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        newLine = parseInt(hunk[1], 10);
        continue;
      }
      if (
        row.startsWith("+++ ") ||
        row.startsWith("--- ") ||
        row.startsWith("diff ") ||
        row.startsWith("index ") ||
        row.startsWith("new file mode") ||
        row.startsWith("deleted file mode") ||
        row.startsWith("similarity index")
      ) {
        continue;
      }
      if (row.startsWith("\\")) continue;

      if (row.startsWith("+") && !row.startsWith("+++")) {
        const text = row.slice(1);
        if (!byFile.has(file)) byFile.set(file, []);
        byFile.get(file).push({ line: newLine, text });
        newLine += 1;
      } else if (row.startsWith(" ")) {
        if (!byFile.has(file)) byFile.set(file, []);
        byFile.get(file).push({ line: newLine, text: row.slice(1) });
        newLine += 1;
      }
    }
  }
  return byFile;
}

function fileMatches(commentFile, diffFile) {
  const a = String(commentFile || "").replace(/^\.\//, "");
  const b = String(diffFile || "").replace(/^\.\//, "");
  if (!a || !b) return false;
  if (a === b) return true;
  return a.endsWith("/" + b) || b.endsWith("/" + a) || path.basename(a) === path.basename(b);
}

function linesForFile(byFile, commentFile) {
  for (const [f, rows] of byFile.entries()) {
    if (fileMatches(commentFile, f)) return rows;
  }
  return [];
}

const LINE_HINTS = [
  { test: /sql|inject|concat/i, patterns: [/\+.*name|SELECT.*\+|' \+ /i, /var q =/i] },
  { test: /hardcoded-secret/i, patterns: [/INTERNAL_TOKEN|sk-demo|process\.env/i] },
  { test: /logic-bug/i, patterns: [/toUpperCase|user\.name/] },
  { test: /fetch-without/i, patterns: [/await fetch\(/] },
  { test: /console|style/i, patterns: [/console\.log/, /\bvar\s+\w/] },
  { test: /\/search|search/i, patterns: [/pathname === "\/search"/] },
  { test: /admin\/stats|admin/i, patterns: [/pathname === "\/admin\/stats"/] },
  { test: /weather/i, patterns: [/pathname === "\/weather"/] },
];

function guessLineFromDiff(comment, rows) {
  if (!rows.length) return null;
  const blob = [comment.reason, comment.message].join(" ");
  const hints = LINE_HINTS.filter((h) => h.test.test(blob));
  const patterns = hints.length ? hints.flatMap((h) => h.patterns) : [];

  for (const { line, text } of rows) {
    if (patterns.some((p) => p.test(text))) return line;
  }
  return rows[0].line;
}

function annotateDiff(diff) {
  const out = [];
  const chunks = diff.split(/(?=^diff --git )/m).filter(Boolean);
  for (const chunk of chunks) {
    let newLine = 0;
    let inHunk = false;
    for (const row of chunk.split("\n")) {
      if (/^@@ -\d+(?:,\d+)? \+(\d+)/.test(row)) {
        newLine = parseInt(row.match(/\+(\d+)/)[1], 10);
        inHunk = true;
        out.push(row);
        continue;
      }
      const meta =
        !inHunk ||
        row.startsWith("diff ") ||
        row.startsWith("index ") ||
        row.startsWith("--- ") ||
        row.startsWith("+++ ") ||
        row.startsWith("new file") ||
        row.startsWith("deleted file") ||
        row.startsWith("similarity ");
      if (meta) {
        if (row) out.push(row);
        continue;
      }
      if (row.startsWith("+") && !row.startsWith("+++")) {
        out.push(`L${newLine} ${row}`);
        newLine += 1;
      } else if (row.startsWith("-") && !row.startsWith("---")) {
        out.push(`     ${row}`);
      } else if (row.startsWith(" ")) {
        out.push(`L${newLine} ${row}`);
        newLine += 1;
      } else if (row) {
        out.push(row);
      }
    }
    out.push("");
  }
  return out.join("\n");
}

function commentGithubBody(c) {
  const sev = String(c.severity || "info").toUpperCase();
  let body = `**[${sev}]** ${c.message || ""}`;
  if (c.reason) body += `\n\n\`${c.reason}\``;
  const suggestion = typeof c.suggestion === "string" ? c.suggestion : "";
  if (suggestion && !suggestion.includes("\n")) {
    body += `\n\n\`\`\`suggestion\n${suggestion}\n\`\`\``;
  }
  return body;
}

function classifyComments(comments, diff) {
  const byFile = parseDiffNewLines(diff);
  return comments.map((c) => {
    const rows = linesForFile(byFile, c.file);
    const canonical =
      [...byFile.keys()].find((f) => fileMatches(c.file, f)) || c.file;
    const inline = Boolean(c.line && rows.some((r) => r.line === c.line));
    return {
      ...c,
      file: canonical,
      inline,
      githubBody: commentGithubBody(c),
    };
  });
}

function buildSummary(modelSummary, comments, note) {
  const parts = [];
  if (modelSummary) parts.push(String(modelSummary).trim());
  if (note) parts.push(note);
  const orphans = (comments || []).filter((c) => !c.inline);
  if (orphans.length) {
    parts.push(
      [
        "Замечания вне diff (не опубликованы как строчные — GitHub отклонил бы review):",
        ...orphans.map(
          (c) => `- \`${c.file || "?"}:${c.line || "?"}\` ${c.message || ""}`
        ),
      ].join("\n")
    );
  }
  const inlineCount = (comments || []).filter((c) => c.inline).length;
  if (!parts.length) {
    parts.push(
      inlineCount
        ? `Строчных замечаний: ${inlineCount}.`
        : "Замечаний по чеклисту нет."
    );
  }
  return parts.join("\n\n");
}

function writeReviewJson(obj) {
  try {
    fs.writeFileSync("review.json", JSON.stringify(obj, null, 2));
  } catch {
    /* ignore */
  }
}

function validatePayload(obj) {
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.comments)) {
    return null;
  }
  const allowed = new Set(["error", "warning", "info"]);
  const comments = obj.comments
    .filter((c) => c && typeof c === "object")
    .map((c) => ({
      file: String(c.file || "").replace(/^\.\//, ""),
      line: parseLine(c.line),
      severity: allowed.has(String(c.severity || "").toLowerCase())
        ? String(c.severity).toLowerCase()
        : "info",
      message: String(c.message || ""),
      reason: String(c.reason || ""),
      suggestion: typeof c.suggestion === "string" ? c.suggestion : "",
    }));
  return {
    summary: typeof obj.summary === "string" ? obj.summary : "",
    comments,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function listGeminiModels(apiKey) {
  const url =
    "https://generativelanguage.googleapis.com/v1beta/models?key=" +
    encodeURIComponent(apiKey);
  const res = await fetch(url);
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`ListModels HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  const names = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => String(m.name || "").replace(/^models\//, ""))
    .filter(Boolean);

  // Prefer flash / small models for CI cost & speed
  const preferred = names.filter((n) => /flash/i.test(n));
  const rest = names.filter((n) => !/flash/i.test(n));
  return [...preferred, ...rest];
}

async function resolveModelCandidates(apiKey) {
  if (process.env.GEMINI_MODEL) {
    return MODEL_CANDIDATES;
  }
  try {
    const live = await listGeminiModels(apiKey);
    if (live.length) {
      const preferred = MODEL_CANDIDATES.filter((m) => live.includes(m));
      const extras = live.filter((m) => !preferred.includes(m));
      return [...preferred, ...extras];
    }
  } catch {
    /* fall through to static list */
  }
  return MODEL_CANDIDATES;
}

async function callGeminiOnce(apiKey, model, system, user) {
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent` +
    `?key=${encodeURIComponent(apiKey)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const err = new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }

    const data = await res.json();
    const parts = data.candidates?.[0]?.content?.parts || [];
    return parts.map((p) => p.text || "").join("\n");
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini(instructions, diff) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set");
  }

  const system = [
    "You are a strict CI code-review bot.",
    "Follow the checklist exactly. Do not invent rules outside it.",
    "Return ONLY valid JSON matching the schema in the checklist.",
    "The diff is annotated: each new-file line starts with L<number>. Copy that number into line. Do not invent line numbers.",
    "Include summary. suggestion is optional and only a single replacement line for an obvious local fix.",
    "Review the git diff only — never assume the rest of the repository.",
  ].join(" ");

  const user = [
    "# Review checklist",
    instructions,
    "",
    "# PR diff (filtered, line numbers are the L<n> prefixes)",
    "```diff",
    diff.slice(0, 120_000),
    "```",
  ].join("\n");

  const models = await resolveModelCandidates(apiKey);
  const errors = [];
  for (const model of models.slice(0, 8)) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt++) {
      try {
        return await callGeminiOnce(apiKey, model, system, user);
      } catch (err) {
        const status = err && err.status;
        const msg = String(err.message || err);
        errors.push(`${model}#${attempt}: ${msg}`);
        // retry transient overload / rate limits; skip dead models quickly
        if (status === 404) break;
        if (status === 503 || status === 429) {
          await sleep(2500 * attempt);
          continue;
        }
        break;
      }
    }
  }

  throw new Error(errors.slice(-4).join(" | ") || "Gemini call failed");
}

async function main() {
  const diffPath = process.argv[2] || "diff.txt";
  const instructionsPath =
    process.env.REVIEW_INSTRUCTIONS ||
    path.join(".github", "review-instructions.md");

  const rawDiff = readFileSafe(diffPath);
  if (rawDiff === null) {
    writeSkipComment(`Не удалось прочитать diff (\`${diffPath}\`), review skipped.`);
    return;
  }

  const { diff, files, skipped } = filterDiff(rawDiff);
  const lineCount = countLines(diff);

  if (!diff.trim()) {
    writeSkipComment(
      skipped.length
        ? `После фильтрации (lock/dist/generated/binary) изменений не осталось. Skipped: ${skipped.join(", ")}.`
        : "Пустой diff — нечего ревьюить."
    );
    return;
  }

  if (lineCount > MAX_DIFF_LINES || files.length > MAX_CHANGED_FILES) {
    writeSkipComment(
      `PR is too large for automatic review (${lineCount} lines, ${files.length} files), review skipped.`
    );
    return;
  }

  const instructions = readFileSafe(instructionsPath);
  if (!instructions) {
    const note = `Fallback: не найден файл инструкций \`${instructionsPath}\`. Модель не вызывалась.`;
    writeReviewJson({ summary: `## AI Code Review\n\n${note}`, comments: [] });
    process.stdout.write(formatReviewMarkdown({ comments: [] }, { note }) + "\n");
    return;
  }

  let modelText;
  try {
    modelText = await callGemini(instructions, annotateDiff(diff));
  } catch (err) {
    const msg = err && err.name === "AbortError" ? "timeout" : String(err.message || err);
    const note = `Fallback: вызов модели не удался (${msg}). CI не падает.`;
    writeReviewJson({ summary: `## AI Code Review\n\n${note}`, comments: [], error: msg });
    process.stdout.write(
      formatReviewMarkdown({ comments: [] }, { note }) + "\n"
    );
    return;
  }

  let parsed = validatePayload(extractJson(modelText));
  if (!parsed) {
    const note = "Fallback: модель вернула невалидный JSON / мусор. CI не падает.";
    writeReviewJson({
      summary: `## AI Code Review\n\n${note}`,
      comments: [],
      raw: String(modelText).slice(0, 4000),
    });
    process.stdout.write(
      formatReviewMarkdown({ comments: [] }, { note }) + "\n"
    );
    return;
  }

  const comments = classifyComments(parsed.comments, diff);
  const note = skipped.length ? `Игнорированы: ${skipped.join(", ")}` : "";
  parsed = {
    summary: buildSummary(parsed.summary, comments, note),
    comments,
  };
  writeReviewJson(parsed);

  process.stdout.write(formatReviewMarkdown(parsed, note ? { note } : {}) + "\n");
}

main().catch((err) => {
  // Last-resort: never fail the process with non-zero if avoidable
  process.stdout.write(
    formatReviewMarkdown(
      { comments: [] },
      { note: `Fallback: необработанная ошибка (${String(err.message || err)}).` }
    ) + "\n"
  );
  process.exitCode = 0;
});
