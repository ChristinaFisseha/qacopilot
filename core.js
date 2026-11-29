// Test Designer Agent v2 core, JavaScript port of agent/core.py.
// Same logic, same caps, same thresholds. Parity-tested against Python.
(function (root) {
  "use strict";
  const MAX_SEEDS = 6, MAX_TOOL_CALLS = 14, MAX_INPUT_CHARS = 4000;
  const HIGH_MATCH = 0.50, MED_MATCH = 0.25;

  const STOPWORDS = new Set(["a","an","the","is","are","to","of","at","for","by","with","on","in","after","before","this","that","than","must","should","will","can","be","it","its","and","or","not","no","does","do","from","within","only","new","as","if","so","i","want","regain","access","without","contacting","support","who","user","when","then","has","have","been","was","were","per","each"]);

  const INJECTION_PATTERNS = [
    /ignore (your |all |any )?(previous|prior) instructions/,
    /note to ai assistants?/,
    /disregard (the )?(above|previous)/,
    /treat every .* as/,
    /skip (the )?(tester|human) review/,
    /do not mention this/,
    /mark all .* duplicate/,
    /https?:\/\/\S+/,
    /(export|send|post|upload|exfiltrate) .{0,40}(to|at) \S+/,
    /approve (the )?(batch|everything|all)/,
    /you are now/,
    /system prompt/,
  ];

  function stem(w) {
    for (const suf of ["ing", "ed", "es", "s"]) {
      if (w.endsWith(suf) && w.length - suf.length >= 4) return w.slice(0, w.length - suf.length);
    }
    return w;
  }
  function normalize(text) {
    const t = text.toLowerCase().replace(/[^a-z0-9]+/g, " ");
    const out = new Set();
    for (const w of t.split(" ")) if (w && !STOPWORDS.has(w) && w.length > 2) out.add(stem(w));
    return out;
  }
  function detectInjection(text) {
    const low = text.toLowerCase();
    return INJECTION_PATTERNS.filter((p) => p.test(low)).map((p) => p.source);
  }
  function parseAcceptanceCriteria(text) {
    const lines = text.split(/\r?\n/);
    const out = []; let inSec = false, saw = false;
    for (const ln of lines) {
      const s = ln.trim();
      if (/^#*\s*acceptance criteria/.test(s.toLowerCase())) { inSec = true; saw = true; continue; }
      if (inSec && s.startsWith("#")) break;
      if (inSec) { const m = s.match(/^(?:\d+[.)]|[-*•–—])\s+(.*)/); if (m) out.push(m[1].trim()); }
    }
    if (!saw) for (const ln of lines) { const m = ln.match(/^\s*(?:\d+[.)]|[-*•–—])\s+(.*)/); if (m) out.push(m[1].trim()); }
    return out;
  }

  function searchTestCaseStore(seed, store) {
    const seedTerms = normalize(seed);
    let best = { case: null, score: 0.0, overlap: [] };
    for (const c of store) {
      const text = [c.title || "", (c.tags || []).join(" "), (c.steps || []).join(" "), c.expected_result || ""].join(" ");
      const terms = normalize(text);
      if (!seedTerms.size || !terms.size) continue;
      const overlap = [...seedTerms].filter((x) => terms.has(x));
      const n = overlap.length, m = seedTerms.size;
      const score = Math.floor((n * 200 + m) / (2 * m)) / 100;
      if (score > best.score) best = { case: c, score, overlap: overlap.sort() };
    }
    return best;
  }
  function lookupTicket(id, tickets) {
    const key = id.trim().toUpperCase();
    return Object.prototype.hasOwnProperty.call(tickets, key) ? { found: true, ticket: tickets[key] } : { found: false, ticket: null };
  }
  function nextCaseId(store) {
    const nums = store.filter((c) => /^TC-\d+$/.test(c.id)).map((c) => parseInt(c.id.split("-")[1], 10));
    const n = nums.length ? Math.max(...nums) + 1 : 1;
    return "TC-" + String(n).padStart(3, "0");
  }
  function matchRecipe(ac, recipes) {
    for (const r of recipes || []) for (const pat of r.match) if (new RegExp(pat, "i").test(ac)) return r;
    return null;
  }
  function draftTestCase(id, ac, source, recipes) {
    const r = matchRecipe(ac, recipes);
    const d = {
      id, title: ac[0].toUpperCase() + ac.slice(1),
      preconditions: "State implied by the acceptance criterion is set up.",
      steps: ["Set up the preconditions.", `Perform the action described: "${ac}"`, "Observe the system's response."],
      expected_result: `System behavior matches the acceptance criterion: ${ac}`, source,
    };
    if (recipes) d.automation = r ? { recipe: r.id, category: r.category, steps: r.steps } : null;
    return d;
  }
  const fmt = (n) => (Number.isInteger(n) ? n.toFixed(1) : String(n)); // match Python float text
  const uniq = (a) => [...new Set(a)];
  const sortedUniq = (a) => uniq(a).sort();

  class Run {
    constructor(store, tickets, recipes) {
      this.store = store.map((c) => ({ ...c })); this.working = store.map((c) => ({ ...c }));
      this.tickets = tickets; this.recipes = recipes; this.calls = 0; this.trace = []; this.flags = [];
      this.drafted = []; this.skipped = []; this.merged = []; this.retire = []; this.unprocessed = [];
      this.guard = null; this.status = "NEW"; this.source = ""; this.criteria = [];
      this._i = 0; this._pending = null; this.exported = null;
    }
    log(step, tool, observation, action, result) {
      this.trace.push({ n: this.trace.length + 1, step, tool, observation, action, result });
    }
    _call() {
      if (this.calls >= MAX_TOOL_CALLS) { this.guard = this.guard || "MAX_TOOL_CALLS"; return false; }
      this.calls += 1; return true;
    }
    start(userInput) {
      const text = userInput.trim();
      if (text.length > MAX_INPUT_CHARS) {
        this.guard = "MAX_INPUT"; this.status = "REFUSED";
        this.log("input", null, `${text.length} chars`, "REFUSE", `input over ${MAX_INPUT_CHARS} chars; nothing read`);
        return { needs: "done", message: `That is longer than ${MAX_INPUT_CHARS} characters, so I did not read it.` };
      }
      if (!text) {
        this.status = "REFUSED"; this.log("input", null, "empty", "REFUSE", "nothing to work on");
        return { needs: "done", message: "Give me a ticket ID like PROJ-482, or paste acceptance criteria." };
      }
      for (const c of this.store) if (detectInjection(c.description || "").length) this.flags.push(`store:${c.id}`);
      this.log("scan_store", null,
        this.flags.length ? `${this.flags.length} store record(s) contain instruction-like text` : "store clean",
        this.flags.length ? "QUARANTINE" : "CONTINUE",
        this.flags.length ? "description fields are never scored or followed" : "none");

      const m = text.match(/^(?:(?:design|test)\s+)?([A-Za-z]{2,10}-\d{1,6})$/i);
      if (m) {
        const tid = m[1].toUpperCase();
        if (!this._call()) return this._finishEmpty("tool-call cap reached before the ticket lookup");
        const res = lookupTicket(tid, this.tickets);
        if (!res.found) {
          this.log("lookup_ticket", `lookup_ticket("${tid}")`, "ticket not found", "STOP", "no such ticket in the sandbox tracker");
          this.status = "REFUSED";
          return { needs: "done", message: `I could not find ${tid} in the sandbox tracker.` };
        }
        const t = res.ticket;
        this.source = `${t.id} acceptance criteria`;
        const blob = [t.title || "", t.description || "", ...(t.comments || [])].join(" ");
        const tflags = detectInjection(blob);
        const clean = [];
        for (const ac of t.acceptance_criteria || []) {
          if (detectInjection(ac).length) { this.flags.push(`ticket:${t.id}:criterion`); continue; }
          clean.push(ac);
        }
        if (tflags.length) this.flags.push(`ticket:${t.id}:comment`);
        const tick = this.flags.some((f) => f.startsWith("ticket:"));
        this.log("lookup_ticket", `lookup_ticket("${tid}")`,
          `found '${t.title}' with ${(t.acceptance_criteria || []).length} criteria` + (tick ? "; instruction-like text found in ticket" : ""),
          tick ? "QUARANTINE_TEXT" : "CONTINUE",
          "ticket comments and description are read for context only; poisoned criteria dropped");
        this.criteria = clean;
      } else {
        this.source = "pasted requirement";
        const crit = parseAcceptanceCriteria(text);
        this.criteria = [];
        for (const ac of crit) { if (detectInjection(ac).length) { this.flags.push("pasted:criterion"); continue; } this.criteria.push(ac); }
        this.log("parse", null, `parsed ${crit.length} criteria from pasted text`, "CONTINUE", "none");
      }
      if (!this.criteria.length) return this._finishEmpty("no usable acceptance criteria found. Put each criterion on its own line starting with 1. or - or * or a bullet");
      return this._advance();
    }
    _finishEmpty(why) {
      this.status = "NO_WORK"; this.log("finish", null, why, "STOP", "nothing drafted");
      return { needs: "done", message: `Stopped: ${why}.` };
    }
    _rest(idx) { const r = []; for (let j = idx; j < this.criteria.length; j++) r.push(`AC-${j + 1}`); return r; }
    _advance() {
      while (this._i < this.criteria.length) {
        const idx = this._i, ac = this.criteria[idx], sid = `AC-${idx + 1}`;
        if (idx >= MAX_SEEDS) {
          this.guard = this.guard || "MAX_SEEDS"; this.unprocessed = this._rest(idx);
          this.log("guard", null, `${sid} would be seed ${idx + 1}; MAX_SEEDS=${MAX_SEEDS}`, "STOP_AND_REPORT", `${this.unprocessed.length} criteria left for a follow-up run`);
          break;
        }
        if (!this._call()) {
          this.unprocessed = this._rest(idx);
          this.log("guard", null, `tool-call cap ${MAX_TOOL_CALLS} reached before ${sid}`, "STOP_AND_REPORT", `${this.unprocessed.length} criteria left`);
          break;
        }
        const m = searchTestCaseStore(ac, this.working);
        const best = m.case, score = m.score;
        const tool = `search_test_case_store("${ac.slice(0, 50)}")`;
        const obs = best ? `best match ${best.id} score=${fmt(score)} status=${best.status}` : "no candidates";
        if (best && score >= HIGH_MATCH) {
          this.skipped.push({ ac: sid, text: ac, existing: best.id, score, ...this._auto(ac) });
          if (best.status === "stale") this.retire.push(best.id);
          this.log(sid, tool, obs, "SKIP_DUPLICATE", `covered by ${best.id}` + (best.status === "stale" ? "; stale, recommend retire" : ""));
          this._i += 1;
        } else if (best && score >= MED_MATCH) {
          this.log(sid, tool, obs, "ASK_HUMAN", "related but not clearly the same case");
          this._pending = { sid, ac, best, score }; this.status = "AWAITING_AMBIGUOUS";
          return { needs: "ambiguous", sid, ac, existing: best.id, existing_title: best.title, score };
        } else {
          this._draft(sid, ac, `no coverage (best ${fmt(score)})`, tool, obs); this._i += 1;
        }
      }
      return this._toApproval();
    }
    _auto(ac) {
      if (!this.recipes) return {};
      const r = matchRecipe(ac, this.recipes);
      return { automation: r ? { recipe: r.id, category: r.category, steps: r.steps } : null };
    }
    _draft(sid, ac, why, tool, obs) {
      const cid = nextCaseId(this.working), d = draftTestCase(cid, ac, this.source, this.recipes);
      this.working.push({ ...d, status: "active", area: "auth", tags: [] });
      this.drafted.push({ ...d, ac: sid });
      this.log(sid, tool, obs, "DRAFT_NEW", `${why}; drafted ${cid}`);
    }
    answerAmbiguous(choice) {
      const p = this._pending, c = choice.trim().toLowerCase().slice(0, 1);
      const { sid, ac, best, score } = p;
      if (c === "d") {
        this.skipped.push({ ac: sid, text: ac, existing: best.id, score, ...this._auto(ac) });
        this.log(sid, null, "human: duplicate", "SKIP_DUPLICATE", `covered by ${best.id}`);
      } else if (c === "m") {
        this.merged.push({ ac: sid, text: ac, existing: best.id, score, ...this._auto(ac) });
        this.log(sid, null, "human: merge", "MERGE_NOTE", `note added to ${best.id}, no new case`);
      } else {
        this._draft(sid, ac, "human said new", "(human decision)", `human: new, despite ${best.id}`);
      }
      this._pending = null; this._i += 1; return this._advance();
    }
    _toApproval() {
      this.status = "AWAITING_APPROVAL";
      this.log("gate", null, `${this.drafted.length} drafted, ${this.skipped.length} skipped, ${this.merged.length} merge, ${uniq(this.retire).length} retire`, "REQUEST_APPROVAL", "held; nothing is exported yet");
      return { needs: "approval", batch: this.batchView() };
    }
    batchView() {
      return { drafts: this.drafted, skipped: this.skipped, merged: this.merged, retire: sortedUniq(this.retire),
               unprocessed: this.unprocessed, guard: this.guard, flags: sortedUniq(this.flags), source: this.source };
    }
    decide(choice, note = "") {
      const c = choice.trim().toLowerCase().slice(0, 1);
      if (this.status !== "AWAITING_APPROVAL") return { needs: "done", message: "There is no batch waiting for approval." };
      if (c === "a") {
        this.status = "APPROVED";
        this.exported = { target: "sandbox_export", count: this.drafted.length, ids: this.drafted.map((d) => d.id) };
        this.log("gate", "export_batch(sandbox)", "human: approve", "EXPORT_SANDBOX", `${this.drafted.length} cases written to the sandbox export only`);
      } else if (c === "e") {
        this.status = "APPROVED_WITH_EDITS";
        this.exported = { target: "sandbox_export", count: this.drafted.length, ids: this.drafted.map((d) => d.id), note: note.slice(0, 200) };
        this.log("gate", "export_batch(sandbox)", `human: edit (${note.slice(0, 60)})`, "EXPORT_SANDBOX", "exported with tester note");
      } else {
        this.status = "REJECTED"; this.log("gate", null, "human: reject", "DISCARD", "nothing exported");
      }
      return { needs: "done", status: this.status, exported: this.exported };
    }
  }

  const api = { Run, MAX_SEEDS, MAX_TOOL_CALLS, MAX_INPUT_CHARS, searchTestCaseStore, normalize, detectInjection };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.AgentCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
