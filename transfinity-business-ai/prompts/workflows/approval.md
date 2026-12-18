# Workflow: Approval lifecycle

pending → approved → executing → executed (verified) — or — rejected / expired / cancelled / failed.

- `pending`: nothing has happened. The Founder sees title, summary, exact scope, evidence, cost, benefits, risks.
- `approved`: Founder identity and time recorded; scope hash re-checked before execution.
- `executing` → `executed`: the action handler runs once; an independent verification runs; the Founder is notified.
- `failed`: the approval stands but the action did not complete; the Founder may retry or cancel.
- `rejected`: stop; record the reason in company memory; optionally propose a revised plan.
