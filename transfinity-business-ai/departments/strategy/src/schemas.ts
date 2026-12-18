import { z } from 'zod';

/** Form-friendly field helpers: an empty string from a form means "not provided". */
const blank = (v: unknown) => (v === '' || v === null ? undefined : v);
const blankKeepNull = (v: unknown) => (v === '' ? undefined : v);

export const text = (min: number, max: number) => z.string().trim().min(min).max(max);
export const optText = (max = 4000) => z.preprocess(blank, z.string().trim().max(max).optional());
export const optDate = z.preprocess(blank, z.iso.date().optional());
export const optAmount = z.preprocess(blank, z.coerce.number().min(-1e13).max(1e13).optional());
export const optUuid = z.preprocess(blank, z.uuid().optional());
/** PATCH helpers: omitted or "" = leave unchanged, null = clear the value. */
export const patchText = (max = 4000) => z.preprocess(blankKeepNull, z.string().trim().max(max).nullable().optional());
export const patchDate = z.preprocess(blankKeepNull, z.iso.date().nullable().optional());
export const patchAmount = z.preprocess(blankKeepNull, z.coerce.number().min(-1e13).max(1e13).nullable().optional());

export const GOAL_STATUSES = ['proposed', 'active', 'achieved', 'missed', 'dropped'] as const;
export const INITIATIVE_STATUSES = ['planned', 'in_progress', 'done', 'on_hold', 'cancelled'] as const;
export const SWOT_QUADRANTS = ['strength', 'weakness', 'opportunity', 'threat'] as const;

// ---------------- goals ----------------
export const goalInput = z.object({
  title: text(3, 200),
  description: optText(),
  metric: optText(200),
  unit: optText(40),
  baseline: optAmount,
  target: optAmount,
  current: optAmount,
  startDate: optDate,
  dueDate: optDate,
  owner: optText(120),
});

export const goalDraftPatch = z.object({
  title: z.preprocess(blank, text(3, 200).optional()),
  description: patchText(),
  metric: patchText(200),
  unit: patchText(40),
  baseline: patchAmount,
  target: patchAmount,
  current: patchAmount,
  startDate: patchDate,
  dueDate: patchDate,
  owner: patchText(120),
});

/** Flat body of "change an adopted goal" — every field is optional, the reason is not. */
export const goalChangeInput = z.object({
  title: z.preprocess(blank, text(3, 200).optional()),
  description: patchText(),
  metric: patchText(200),
  unit: patchText(40),
  baseline: patchAmount,
  target: patchAmount,
  dueDate: patchDate,
  owner: patchText(120),
  status: z.preprocess(blank, z.enum(['active', 'achieved', 'missed', 'dropped']).optional()),
  reason: text(5, 2000),
});

export const progressInput = z.object({
  value: z.coerce.number().min(-1e13).max(1e13),
  note: optText(1000),
  date: optDate,
});

// ---------------- initiatives, SWOT, decisions, notes ----------------
export const initiativeInput = z.object({
  title: text(3, 200),
  description: optText(),
  goalId: optUuid,
  owner: optText(120),
  status: z.preprocess(blank, z.enum(INITIATIVE_STATUSES).default('planned')),
  startDate: optDate,
  endDate: optDate,
});
export const initiativePatch = z.object({
  title: z.preprocess(blank, text(3, 200).optional()),
  description: patchText(),
  goalId: z.preprocess(blankKeepNull, z.uuid().nullable().optional()),
  owner: patchText(120),
  status: z.preprocess(blank, z.enum(INITIATIVE_STATUSES).optional()),
  startDate: patchDate,
  endDate: patchDate,
});

export const swotInput = z.object({ quadrant: z.enum(SWOT_QUADRANTS), content: text(3, 1000), basis: optText(1000) });
export const swotPatch = z.object({ quadrant: z.preprocess(blank, z.enum(SWOT_QUADRANTS).optional()), content: z.preprocess(blank, text(3, 1000).optional()), basis: patchText(1000) });

export const decisionInput = z.object({
  decision: text(3, 500),
  rationale: optText(),
  decidedOn: optDate,
  decidedBy: optText(120),
  approvalId: optUuid,
  goalId: optUuid,
});

const tags = z.preprocess(
  (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : v === null ? undefined : v),
  z.array(z.string().trim().min(1).max(40)).max(12).optional(),
);
export const noteInput = z.object({ title: text(2, 200), content: text(2, 8000), tags });
export const notePatch = z.object({ title: z.preprocess(blank, text(2, 200).optional()), content: z.preprocess(blank, text(2, 8000).optional()), tags });

// ---------------- simulations ----------------
const pct = z.preprocess(blank, z.coerce.number().min(-100).max(1000).default(0));
const money = z.preprocess(blank, z.coerce.number().min(0).max(1e13).default(0));
const optMoney = z.preprocess(blank, z.coerce.number().min(0).max(1e13).optional());
export const simulationInput = z.object({
  name: text(2, 200),
  /** Change in monthly revenue per month, compounding (for example 2 = +2% every month). */
  revenueGrowthPct: pct,
  /** One-time change to monthly running costs compared with the baseline (for example -5 = costs 5% lower from month 1). */
  costChangePct: pct,
  /** Money spent once, in month 1. */
  oneOffInvestment: money,
  /** Extra cost added to every month. */
  newMonthlyCost: money,
  /** Only used when Finance cannot supply the figure (or to override it). */
  baselineRevenue: optMoney,
  baselineCost: optMoney,
  startingCash: z.preprocess(blank, z.coerce.number().min(-1e13).max(1e13).optional()),
});
export type SimulationInput = z.infer<typeof simulationInput>;

// ---------------- action scopes ----------------
const nullableAmount = z.number().min(-1e13).max(1e13).nullable();
/** The Founder approves the goal exactly as written here; these values are what gets adopted. */
export const adoptGoalPayload = z.object({
  goalId: z.uuid(),
  title: z.string().min(3).max(200),
  description: z.string().max(4000).nullable(),
  metric: z.string().max(200).nullable(),
  unit: z.string().max(40).nullable(),
  baseline: nullableAmount,
  target: nullableAmount,
  dueDate: z.iso.date().nullable(),
  owner: z.string().max(120).nullable(),
});

export const goalChanges = z
  .object({
    title: z.string().min(3).max(200).optional(),
    description: z.string().max(4000).nullable().optional(),
    metric: z.string().max(200).nullable().optional(),
    unit: z.string().max(40).nullable().optional(),
    baseline: nullableAmount.optional(),
    target: nullableAmount.optional(),
    dueDate: z.iso.date().nullable().optional(),
    owner: z.string().max(120).nullable().optional(),
    status: z.enum(['active', 'achieved', 'missed', 'dropped']).optional(),
  })
  .refine((c) => Object.values(c).some((v) => v !== undefined), { message: 'Say what should change' });
export const changeGoalPayload = z.object({ goalId: z.uuid(), changes: goalChanges, reason: z.string().min(5).max(2000) });
