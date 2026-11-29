/* Triage agent. Reads the Executor's results and drafts bug tickets. It never writes anything itself:
   tickets only reach the sandbox tracker after a person approves them at gate 2.
   Severity comes from the test's category (security high, functional medium, ui low), not from a guess.
   Everything copied out of the page is sanitized first, because page text is untrusted. */
(function (root) {
  "use strict";
  const Core = (typeof require !== "undefined" && typeof module !== "undefined") ? require("./core.js") : root.AgentCore;
  const SEVERITY = { security: "High", functional: "Medium", ui: "Low" };
  const DUP_THRESHOLD = 0.5;

  function sanitize(text) {
    const t = String(text || "").replace(/\s+/g, " ").trim().slice(0, 200);
    return Core.detectInjection(t).length ? "[text from the page was quarantined: it looked like instructions]" : t;
  }
  // Words that appear in almost every ticket about this product. They say nothing about whether two issues are the same.
  const GENERIC = new Set(["reset", "password", "page", "link", "user", "login", "account", "expected", "contain", "says", "screen", "the", "button"]);
  function tokens(s) { return new Set([...Core.normalize(s)].filter((w) => !GENERIC.has(w))); }
  function overlap(a, b) {
    const A = tokens(a), B = tokens(b); if (!A.size || !B.size) return 0;
    let n = 0; for (const w of A) if (B.has(w)) n++;
    return n / Math.min(A.size, B.size);
  }

  // Low confidence = the two attempts failed for different reasons. The pipeline then asks the Executor for one more try.
  function assess(result) {
    if (result.verdict !== "real_failure") return { confidence: "n/a", needsRetry: false };
    const [a, b] = result.attempts;
    const same = a && b && a.failedStep === b.failedStep && a.reason === b.reason;
    return { confidence: same ? "high" : "low", needsRetry: !same };
  }

  function findDuplicate(title, actual, issues) {
    let best = null;
    for (const iss of issues) {
      const s = overlap(iss.title, title + " " + actual);
      const s2 = overlap(title, iss.title);
      const score = Math.max(s, s2 >= DUP_THRESHOLD ? s2 : 0);
      if (score >= DUP_THRESHOLD && (!best || score > best.score)) best = { id: iss.id, status: iss.status, title: iss.title, score: Math.round(score * 100) / 100 };
    }
    return best;
  }

  // items: [{item, result}] -> {tickets, designerNotes, manual, passed}
  function triage(rows, issues) {
    const tickets = [], designerNotes = [], manual = [], passed = [], seen = new Map();
    for (const { item, result } of rows) {
      if (result.verdict === "pass") { passed.push(item.id); continue; }
      if (result.verdict === "manual") { manual.push(item.id); continue; }
      if (result.verdict === "stopped") { manual.push(item.id + " (stopped by a cap)"); continue; }
      if (result.verdict === "outdated") {
        const last = result.attempts[result.attempts.length - 1];
        designerNotes.push({ caseId: item.caseId || item.id, note: "Looks outdated: " + sanitize(last.reason) + ". Suggest retiring or rewriting it. No bug ticket drafted." });
        continue;
      }
      const last = result.attempts[result.attempts.length - 1];
      const sig = (last.failedStep || "") + "|" + (last.reason || "");
      if (seen.has(sig)) { seen.get(sig).alsoCovers.push(item.id); continue; }
      const flaky = result.verdict === "flaky";
      const actual = sanitize(last.reason || result.attempts[0].reason);
      const title = (flaky ? "Intermittent: " : "") + item.title.replace(/\.$/, "") + " (" + (flaky ? "failed once, passed on retry" : "fails") + ")";
      const dup = findDuplicate(item.title, actual, issues);
      const t = {
        title: title.slice(0, 140),
        label: flaky ? "flaky" : "bug",
        severity: flaky ? "Low" : (SEVERITY[item.category] || "Medium"),
        category: item.category || "functional",
        sourceCase: item.id,
        alsoCovers: [],
        steps_to_reproduce: last.evidence.map((e) => sanitize(e.step)),
        expected: sanitize(item.text || item.title),
        actual,
        confidence: assess(result).confidence,
        attempts: result.attempts.length,
        duplicate: dup ? { id: dup.id, status: dup.status, title: dup.title, score: dup.score,
                           action: dup.status === "closed" ? "reopen_note" : "comment" } : null,
      };
      seen.set(sig, t); tickets.push(t);
    }
    return { tickets, designerNotes, manual, passed };
  }

  const api = { triage, assess, sanitize, findDuplicate, SEVERITY };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.Triage = api;
})(typeof window !== "undefined" ? window : globalThis);
