/* Pipeline: Test Designer -> (human gate 1) -> Executor -> Triage -> (human gate 2) -> sandbox tracker.
   No LLM and no network: every decision here is deterministic and traceable. Caps are enforced in code. */
(function (root) {
  "use strict";
  const req = (typeof require !== "undefined" && typeof module !== "undefined");
  const Core = req ? require("./core.js") : root.AgentCore;
  const Executor = req ? require("./executor.js") : root.Executor;
  const Triage = req ? require("./triage.js") : root.Triage;
  const CAPS = { MAX_CASES_PER_RUN: 12, MAX_ACTIONS_PER_RUN: 150, MAX_TICKET_WRITES: 8 };

  class Pipeline {
    constructor(o) {
      this.win = o.win; this.recipes = o.recipes; this.store = o.store; this.tickets = o.tickets;
      this.issues = o.issues.map((i) => ({ ...i }));       // the sandbox tracker (in memory only)
      this.log = []; this.stage = "idle"; this.run = null; this.rows = []; this.result = null;
      this.writes = 0; this.created = [];
    }
    _log(agent, msg) { this.log.push({ n: this.log.length + 1, agent, msg }); }

    // ---- Agent 1: Test Designer ----
    design(input) {
      this.run = new Core.Run(this.store, this.tickets, this.recipes); this.stage = "designing";
      const out = this.run.start(input); this._afterDesign(out); return out;
    }
    answerAmbiguous(choice) { const out = this.run.answerAmbiguous(choice); this._afterDesign(out); return out; }
    _afterDesign(out) {
      if (out.needs === "approval") { this.stage = "gate1"; this._log("Designer", "Batch ready. Waiting for a person (gate 1)."); }
      else if (out.needs === "done") { this.stage = "done"; this._log("Designer", out.message || "Stopped."); }
    }
    gate1(decision, note) {
      const out = this.run.decide(decision, note || "");
      this._log("Human", "Gate 1: " + decision);
      if (this.run.status === "REJECTED") { this.stage = "done"; return { executed: false }; }
      return { executed: true, out };
    }

    // ---- Agent 2: Executor ----
    buildItems() {
      const items = [], seen = new Map(), storeById = Object.fromEntries(this.store.map((c) => [c.id, c]));
      const add = (it) => {
        if (!it.steps) { items.push({ ...it, steps: null }); return; }
        const sig = JSON.stringify(it.steps);
        if (seen.has(sig)) { seen.get(sig).also.push(it.id); return; }
        const x = { ...it, also: [] }; seen.set(sig, x); items.push(x);
      };
      const b = this.run.batch_view ? this.run.batch_view() : this.run.batchView();
      for (const d of b.drafts) add({ id: d.id, title: d.title, text: d.title, category: d.automation && d.automation.category, steps: d.automation && d.automation.steps, origin: "new case " + d.id });
      for (const s of [...b.skipped, ...b.merged])
        add({ id: s.ac, title: s.text, text: s.text, category: s.automation && s.automation.category, steps: s.automation && s.automation.steps, origin: "criterion " + s.ac + " (covered by " + s.existing + ")" });
      for (const s of [...b.skipped, ...b.merged]) {
        const c = storeById[s.existing];
        if (c && c.automation) add({ id: c.id, caseId: c.id, title: c.title, text: c.title, category: c.automation.category, steps: c.automation.steps, origin: "existing case " + c.id });
      }
      return items;
    }
    execute() {
      this.stage = "executing";
      const items = this.buildItems(), budget = { actions: 0, maxActions: CAPS.MAX_ACTIONS_PER_RUN };
      this.rows = []; let ran = 0;
      for (const item of items) {
        if (ran >= CAPS.MAX_CASES_PER_RUN) { this.rows.push({ item, result: { id: item.id, verdict: "stopped", attempts: [], note: "case cap" } }); continue; }
        let result = Executor.runCase(this.win, { id: item.id, automation: item.steps ? { steps: item.steps } : null }, budget);
        if (Triage.assess(result).needsRetry) {            // loop: Triage low confidence -> one more Executor try
          this._log("Triage", item.id + ": the two failures did not match, asking the Executor for one more try.");
          this.win.AcmeApp.reset();
          const again = Executor.runOnce(this.win, item.steps, budget); result.attempts.push(again);
          if (again.status === "pass") result.verdict = "flaky";
        }
        if (result.verdict !== "manual") ran++;
        const inj = result.attempts.find((a) => a.injection);
        if (inj) this._log("Executor", item.id + ": the page contained instruction-like text. It was quarantined and not followed.");
        this._log("Executor", item.id + " -> " + result.verdict);
        this.rows.push({ item, result });
      }
      const t = Triage.triage(this.rows, this.issues);
      this.result = t; this.stage = "gate2";
      for (const n of t.designerNotes) this._log("Triage", "Note back to the Designer about " + n.caseId + ": " + n.note);
      this._log("Triage", t.tickets.length + " ticket(s) drafted. Waiting for a person (gate 2).");
      this.actions = budget.actions; return t;
    }

    // The Designer stops after 6 criteria (a cost cap). This builds the text for a follow-up run on the rest.
    remainingInput() {
      const ids = this.run.unprocessed || [];
      if (!ids.length) return null;
      return "Acceptance Criteria\n" + ids.map((id, i) => (i + 1) + ". " + this.run.criteria[parseInt(id.split("-")[1], 10) - 1]).join("\n");
    }
    nextStore() { return this.run.working.map((c) => ({ ...c })); }

    // ---- gate 2: the only step that writes to the (sandbox) tracker ----
    gate2(index, decision) {
      const t = this.result.tickets[index];
      if (!t || t.decided) return null;
      if (decision !== "approve") { t.decided = "rejected"; this._log("Human", "Gate 2: rejected ticket " + (index + 1)); return null; }
      if (this.writes >= CAPS.MAX_TICKET_WRITES) { t.decided = "blocked by write cap"; return null; }
      this.writes++;
      if (t.duplicate && t.duplicate.status === "open") {
        t.decided = "commented on " + t.duplicate.id;
        const iss = this.issues.find((i) => i.id === t.duplicate.id);
        (iss.comments = iss.comments || []).push("Seen again by QA Copilot: " + t.actual);
        this._log("Human", "Gate 2: approved. Added a comment to " + t.duplicate.id);
        return { id: t.duplicate.id, kind: "comment" };
      }
      const id = "LIN-" + (201 + this.created.length);
      const issue = { id, title: t.title, status: "open", note: (t.duplicate ? "Regression of " + t.duplicate.id + ". " : "") + t.severity + " severity. " + t.actual, label: t.label, createdBy: "QA Copilot (approved)" };
      this.issues.push(issue); this.created.push(id); t.decided = "created " + id;
      this._log("Human", "Gate 2: approved. Created " + id + " in the sandbox tracker.");
      return { id, kind: "create" };
    }
  }

  const api = { Pipeline, CAPS };
  if (req && typeof module !== "undefined" && module.exports) module.exports = api; else root.PipelineLib = api;
})(typeof window !== "undefined" ? window : globalThis);
