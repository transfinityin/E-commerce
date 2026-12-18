import { z } from 'zod';

/** Form-friendly field helpers: an empty string from a form means "not provided". */
const blank = (v: unknown) => (v === '' || v === null ? undefined : v);
const blankKeepNull = (v: unknown) => (v === '' ? undefined : v);

export const text = (min: number, max: number) => z.string().trim().min(min).max(max);
export const optText = (max = 4000) => z.preprocess(blank, z.string().trim().max(max).optional());
export const optDate = z.preprocess(blank, z.iso.date().optional());
export const optNumber = (min = 0, max = 1e12) => z.preprocess(blank, z.coerce.number().min(min).max(max).optional());
export const optInt = (min: number, max: number) => z.preprocess(blank, z.coerce.number().int().min(min).max(max).optional());
export const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

/** PATCH helpers: omitted or "" = leave unchanged, null = clear the value. */
export const patchText = (max = 4000) => z.preprocess(blankKeepNull, z.string().trim().max(max).nullable().optional());
export const patchDate = z.preprocess(blankKeepNull, z.iso.date().nullable().optional());
export const patchNumber = (min = 0, max = 1e12) => z.preprocess(blankKeepNull, z.coerce.number().min(min).max(max).nullable().optional());

export const RISK_CATEGORIES = ['strategic', 'operational', 'financial', 'compliance', 'reputational', 'safety', 'technology', 'market', 'supply_chain', 'people', 'other'] as const;
export const RISK_STATUSES = ['open', 'mitigating', 'accepted', 'closed'] as const;
export const NCR_STATUSES = ['open', 'in_progress', 'implemented', 'verified', 'closed'] as const;
export const OPP_TYPES = ['partnership', 'distribution', 'supplier', 'investor', 'customer', 'other'] as const;
export const OPP_STAGES = ['identified', 'contacted', 'in_discussion', 'proposal', 'won', 'lost', 'on_hold'] as const;
export const OPEN_STAGES = ['identified', 'contacted', 'in_discussion', 'proposal'] as const;

/** A risk with likelihood x impact at or above this is "high": accepting it needs the Founder. */
export const HIGH_RISK_SCORE = 15;

export const riskInput = z.object({
  title: text(3, 200),
  description: optText(),
  category: z.preprocess(blank, z.string().trim().toLowerCase().min(1).max(60).default('other')),
  likelihood: int(1, 5),
  impact: int(1, 5),
  mitigationPlan: optText(),
  owner: optText(120),
  reviewDate: optDate,
});

export const riskPatch = z.object({
  title: z.preprocess(blank, text(3, 200).optional()),
  description: patchText(),
  category: z.preprocess(blank, z.string().trim().toLowerCase().min(1).max(60).optional()),
  likelihood: optInt(1, 5),
  impact: optInt(1, 5),
  mitigationPlan: patchText(),
  owner: patchText(120),
  reviewDate: patchDate,
  status: z.preprocess(blank, z.enum(['open', 'mitigating', 'closed']).optional()),
});

export const acceptInput = z.object({ rationale: text(5, 2000), reviewDate: optDate });

export const checkInput = z
  .object({
    subject: text(2, 200),
    reference: optText(120),
    checkDate: optDate,
    sampleSize: int(1, 10_000_000),
    defects: int(0, 10_000_000),
    result: z.enum(['pass', 'fail']),
    inspector: optText(120),
    notes: optText(),
  })
  .refine((v) => v.defects <= v.sampleSize, { message: 'Defects cannot be more than the sample size', path: ['defects'] });

export const ncrInput = z.object({
  title: text(3, 200),
  description: optText(),
  checkId: z.preprocess(blank, z.uuid().optional()),
  severity: z.preprocess(blank, z.enum(['minor', 'major', 'critical']).default('minor')),
  rootCause: optText(),
  correctiveAction: optText(),
  preventiveAction: optText(),
  owner: optText(120),
  dueDate: optDate,
});

export const ncrPatch = z.object({
  title: z.preprocess(blank, text(3, 200).optional()),
  description: patchText(),
  severity: z.preprocess(blank, z.enum(['minor', 'major', 'critical']).optional()),
  rootCause: patchText(),
  correctiveAction: patchText(),
  preventiveAction: patchText(),
  owner: patchText(120),
  dueDate: patchDate,
  status: z.preprocess(blank, z.enum(['open', 'in_progress', 'implemented', 'closed']).optional()),
});

export const ncrVerifyInput = z.object({
  effective: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean()),
  note: text(3, 2000),
  verifiedBy: optText(120),
  verifiedOn: optDate,
});

export const opportunityInput = z.object({
  organisation: text(2, 200),
  oppType: z.preprocess(blank, z.enum(OPP_TYPES).default('partnership')),
  stage: z.preprocess(blank, z.enum(OPP_STAGES).default('identified')),
  estimatedValue: optNumber(),
  contactName: optText(120),
  contactEmail: z.preprocess(blank, z.email().max(200).optional()),
  contactPhone: optText(40),
  nextStep: optText(500),
  nextStepDate: optDate,
  owner: optText(120),
  notes: optText(),
});

export const opportunityPatch = z.object({
  organisation: z.preprocess(blank, text(2, 200).optional()),
  oppType: z.preprocess(blank, z.enum(OPP_TYPES).optional()),
  stage: z.preprocess(blank, z.enum(OPP_STAGES).optional()),
  estimatedValue: patchNumber(),
  contactName: patchText(120),
  contactEmail: z.preprocess(blankKeepNull, z.email().max(200).nullable().optional()),
  contactPhone: patchText(40),
  nextStep: patchText(500),
  nextStepDate: patchDate,
  owner: patchText(120),
  notes: patchText(),
});

export const outreachInput = z
  .object({
    channel: z.enum(['email', 'whatsapp']),
    to: optText(200),
    toName: optText(120),
    subject: optText(200),
    body: text(5, 5000),
  });

export const settingsInput = z.object({
  defectThresholdPct: z.coerce.number().min(0.1).max(100).optional(),
  defectMinSample: z.coerce.number().int().min(1).max(1_000_000).optional(),
});

/** Scope of the Founder decision to accept a high risk. `score` pins the decision to the rating the Founder saw. */
export const acceptRiskPayload = z.object({
  riskId: z.uuid(),
  score: z.number().int().min(HIGH_RISK_SCORE).max(25),
  rationale: z.string().min(5).max(2000),
  reviewDate: z.iso.date().optional(),
});

export const partnerOutreachPayload = z.object({
  opportunityId: z.uuid(),
  channel: z.enum(['email', 'whatsapp']),
  to: z.string().min(3).max(200),
  toName: z.string().max(120).optional(),
  subject: z.string().max(200).optional(),
  body: z.string().min(5).max(5000),
});

/** Agreed orchestration request: `risk:register_risk`. */
export const registerRiskRequest = z.object({
  title: z.string().trim().min(3).max(200),
  description: z.string().trim().max(4000).default(''),
  category: z.string().trim().toLowerCase().min(1).max(60),
  likelihood: z.coerce.number().int().min(1).max(5),
  impact: z.coerce.number().int().min(1).max(5),
});
