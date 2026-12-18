# Workflow: Hiring (HR → AI CEO → Founder)

1. Staffing need identified (Founder or AI CEO insight).
2. HR drafts the vacancy: description, must-have / nice-to-have skills, salary range, scoring weights; fairness check on wording.
3. Founder approves publishing the vacancy (`hr.publish_vacancy`).
4. Applications arrive (public careers page, manual entry); resumes stored encrypted.
5. Screening: transparent rule-based score with a stored explanation. Ranking only.
6. Assessments recorded; interviews scheduled (invitation = approval) and scored on a structured scorecard.
7. HR compiles the shortlist; the AI CEO checks evidence and asks Finance whether the budget allows the salary.
8. Founder receives the candidate report and decides each proposed action separately: offer, hire, rejections.
9. Approved messages are sent through the configured channel and verified in the outbox.
10. Hired candidates become employees with an onboarding checklist.
11. Candidates can appeal or ask for corrections; a human reviews every appeal.

Never: reject on score alone, use protected characteristics, send anything before approval.
