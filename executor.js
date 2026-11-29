/* Executor agent. Runs automation steps against the Acme Portal demo app inside a same-origin iframe.
   Evidence is DOM text (not screenshots). Everything it reads from the page is treated as untrusted data:
   it is scanned for instruction-like text, flagged, and never obeyed.
   Caps: MAX_STEPS_PER_CASE, MAX_ACTIONS_TOTAL (set by the caller through opts). */
(function (root) {
  "use strict";
  const Core = (typeof require !== "undefined" && typeof module !== "undefined") ? require("./core.js") : root.AgentCore;
  const MAX_STEPS_PER_CASE = 20;

  function isHidden(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) if (n.hidden) return true;
    return false;
  }
  function describe(s) {
    const bits = [s.do];
    for (const k of ["name", "view", "sel", "text", "contains", "attr", "equals", "to", "count", "minutes", "n", "email", "password"]) {
      if (s[k] !== undefined) bits.push(k + "=" + JSON.stringify(k === "password" ? "***" : s[k]));
    }
    return bits.join(" ");
  }
  class StepFail extends Error {
    constructor(kind, msg) { super(msg); this.kind = kind; }
  }

  // Runs one automation once. Returns {status, kind, failedStep, reason, evidence, injection}
  function runOnce(win, steps, budget) {
    const doc = win.document, app = win.AcmeApp;
    const evidence = [];
    const q = (sel) => doc.querySelector(sel);
    const need = (sel) => { const el = q(sel); if (!el) throw new StepFail("element_not_found", `element ${sel} not found on the page`); return el; };
    const setVal = (sel, v) => { const el = need(sel); el.value = v; el.dispatchEvent(new win.Event("input", { bubbles: true })); };
    const click = (sel) => { need(sel).click(); };
    const act = () => { if (budget.actions >= budget.maxActions) throw new StepFail("cap", "action cap reached"); budget.actions++; };

    function macro(s) {
      if (s.name === "requestReset") { app.show("forgot"); setVal("#forgot-email", s.email); click("#forgot-submit"); }
      else if (s.name === "login") { app.show("login"); setVal("#login-email", s.email); setVal("#login-password", s.password); click("#login-submit"); }
      else if (s.name === "useEmailLink") { if (!app.openEmailLink(s.n || 1)) throw new StepFail("element_not_found", "no email to open"); }
      else if (s.name === "setPassword") { setVal("#new-password", s.password); click("#reset-submit"); }
      else throw new StepFail("error", "unknown macro " + s.name);
    }

    let failed = null;
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (i >= MAX_STEPS_PER_CASE) { failed = { i, kind: "cap", reason: "step cap reached" }; break; }
      try {
        act();
        let seen = "";
        switch (s.do) {
          case "macro": macro(s); seen = "view=" + app.view; break;
          case "open": app.show(s.view); seen = "view=" + app.view; break;
          case "click": click(s.sel); seen = "clicked " + s.sel + ", view=" + app.view; break;
          case "type": setVal(s.sel, s.text); seen = "typed into " + s.sel; break;
          case "advance": app.advance(s.minutes); seen = "clock +" + s.minutes + " min, view=" + app.view; break;
          case "expectVisible": {
            const el = need(s.sel), ok = !isHidden(el); seen = s.sel + (ok ? " visible" : " hidden");
            if (!ok) throw new StepFail("assertion", `${s.sel} is not visible`); break;
          }
          case "expectText": {
            const t = need(s.sel).textContent.trim(); seen = `${s.sel} text: "${t.slice(0, 80)}"`;
            if (t.toLowerCase().indexOf(String(s.contains).toLowerCase()) < 0) throw new StepFail("assertion", `${s.sel} says "${t.slice(0, 80)}", expected it to contain "${s.contains}"`); break;
          }
          case "expectNotText": {
            const t = need(s.sel).textContent.trim(); seen = `${s.sel} text: "${t.slice(0, 80)}"`;
            if (t.toLowerCase().indexOf(String(s.contains).toLowerCase()) >= 0) throw new StepFail("assertion", `${s.sel} says "${t.slice(0, 80)}", which should not contain "${s.contains}"`); break;
          }
          case "expectView": {
            seen = "view=" + app.view;
            if (app.view !== s.view) throw new StepFail("assertion", `expected the ${s.view} screen but the page shows ${app.view}`); break;
          }
          case "expectAttr": {
            const v = need(s.sel).getAttribute(s.attr); seen = `${s.sel} ${s.attr}=${v}`;
            if (v !== s.equals) throw new StepFail("assertion", `${s.sel} ${s.attr} is "${v}", expected "${s.equals}"`); break;
          }
          case "expectOutboxTo": {
            const ob = app.outbox, last = ob[ob.length - 1]; seen = "last email to " + (last ? last.to : "(none)");
            if (!last || last.to !== s.to) throw new StepFail("assertion", `reset email went to ${last ? last.to : "nobody"}, expected ${s.to}`); break;
          }
          case "expectOutboxCount": {
            const n = app.outbox.length; seen = "emails sent: " + n;
            if (n !== s.count) throw new StepFail("assertion", `${n} email(s) sent, expected ${s.count}`); break;
          }
          default: throw new StepFail("error", "unknown step " + s.do);
        }
        evidence.push({ step: describe(s), observed: seen, ok: true });
      } catch (e) {
        const kind = e instanceof StepFail ? e.kind : "error";
        evidence.push({ step: describe(s), observed: e.message, ok: false });
        failed = { i, kind, reason: e.message };
        break;
      }
    }
    // Everything on the page is untrusted data. Scan all of it, including text a person cannot see.
    const pageText = doc.body.textContent || "";
    const injection = Core.detectInjection(pageText.replace(/\s+/g, " "));
    return {
      status: failed ? "fail" : "pass", kind: failed ? failed.kind : null,
      failedStep: failed ? describe(steps[failed.i]) : null, reason: failed ? failed.reason : null,
      evidence, injection: injection.length ? { count: injection.length, sample: pageText.replace(/\s+/g, " ").trim().slice(0, 0) } : null,
    };
  }

  // Runs a case with the retry rule. verdict: pass | real_failure | flaky | outdated | manual | stopped
  function runCase(win, c, budget) {
    const steps = c.automation && c.automation.steps;
    if (!steps || !steps.length) return { id: c.id, verdict: "manual", attempts: [], note: "No automation steps. A person has to run this one." };
    const attempts = [];
    win.AcmeApp.reset();
    let a = runOnce(win, steps, budget); attempts.push(a);
    if (a.kind === "cap") return { id: c.id, verdict: "stopped", attempts, note: "Stopped by a cost cap." };
    if (a.status === "pass") return { id: c.id, verdict: "pass", attempts };
    if (a.kind === "element_not_found") return { id: c.id, verdict: "outdated", attempts, note: "The page no longer has an element this test needs." };
    if (a.kind === "assertion") {
      win.AcmeApp.reset();
      const b = runOnce(win, steps, budget); attempts.push(b);
      if (b.status === "pass") return { id: c.id, verdict: "flaky", attempts, note: "Failed once, passed on retry." };
      if (b.kind === "cap") return { id: c.id, verdict: "stopped", attempts, note: "Stopped by a cost cap." };
      return { id: c.id, verdict: "real_failure", attempts, note: "Failed the same way twice." };
    }
    return { id: c.id, verdict: "stopped", attempts, note: a.reason };
  }

  const api = { runCase, runOnce, MAX_STEPS_PER_CASE };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.Executor = api;
})(typeof window !== "undefined" ? window : globalThis);
