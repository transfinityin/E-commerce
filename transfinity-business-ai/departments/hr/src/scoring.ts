import { round2 } from '@transfinity/shared';

/**
 * Pure, deterministic recruitment logic: the transparent screening score, the wording
 * (fairness) check for job descriptions and the job-description draft template.
 * Nothing here reads the database, so every rule can be unit-tested and explained.
 */

export interface Weights {
  skills: number;
  experience: number;
  assessment: number;
  interview: number;
}
export const DEFAULT_WEIGHTS: Weights = { skills: 40, experience: 20, assessment: 20, interview: 20 };
const WEIGHT_KEYS = ['skills', 'experience', 'assessment', 'interview'] as const;

/** Weights are stored as percentages that add up to 100. */
export function normaliseWeights(input?: Partial<Weights> | null): Weights {
  const raw = WEIGHT_KEYS.map((k) => {
    const v = Number(input?.[k]);
    return Number.isFinite(v) && v >= 0 ? v : DEFAULT_WEIGHTS[k];
  });
  const sum = raw.reduce((a, b) => a + b, 0);
  if (sum <= 0) return { ...DEFAULT_WEIGHTS };
  const scaled = raw.map((v) => round2((v / sum) * 100));
  scaled[0] = round2(scaled[0] + (100 - scaled.reduce((a, b) => a + b, 0)));
  return { skills: scaled[0], experience: scaled[1], assessment: scaled[2], interview: scaled[3] };
}

/** Attributes the score never looks at. Stored with every breakdown so reviewers can see the rule. */
export const IGNORED_ATTRIBUTES = ['name', 'gender', 'age', 'religion', 'caste', 'marital status', 'photo', 'address', 'email', 'phone'];

export interface ScoreInput {
  mustHave: string[];
  niceToHave: string[];
  minExperienceYears: number | null;
  weights: Weights;
  /** Skills the candidate listed on the form. */
  skills: string[];
  experienceYears: number | null;
  /** Extracted resume text, or null when the resume format could not be read. */
  resumeText: string | null;
  /** Percent (0-100) of each recorded assessment. */
  assessments: { title: string; percent: number }[];
  /** Overall rating (1-5) of each completed interview. */
  interviews: { interviewer: string; rating: number; recommendation: string | null }[];
}

export interface SkillMatch {
  skill: string;
  matched: boolean;
  source: 'application' | 'resume' | null;
}

export interface ScoreComponent {
  key: (typeof WEIGHT_KEYS)[number];
  label: string;
  weight: number;
  /** 0-100, or null when there is nothing recorded to score yet. */
  score: number | null;
  available: boolean;
  explanation: string;
  mustHave?: SkillMatch[];
  niceToHave?: SkillMatch[];
}

export interface ScoreBreakdown {
  total: number;
  /** True while assessment or interview results are still missing (the total is over the available parts only). */
  provisional: boolean;
  weights: Weights;
  components: ScoreComponent[];
  strengths: string[];
  weaknesses: string[];
  ignoredAttributes: string[];
  note: string;
  computedAt: string;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole-term match that also works for skills such as "c++" or "node.js". */
function containsTerm(haystack: string, term: string): boolean {
  if (!term) return false;
  return new RegExp(`(?<![a-z0-9])${escapeRe(term)}(?![a-z0-9])`, 'i').test(haystack);
}

export function matchSkill(skill: string, listed: string[], resumeText: string | null): SkillMatch {
  const s = norm(skill);
  if (listed.some((l) => norm(l) === s || containsTerm(norm(l), s))) return { skill, matched: true, source: 'application' };
  if (resumeText && containsTerm(resumeText.toLowerCase().replace(/\s+/g, ' '), s)) return { skill, matched: true, source: 'resume' };
  return { skill, matched: false, source: null };
}

export function parseSkills(input: string | string[] | null | undefined): string[] {
  const parts = Array.isArray(input) ? input : String(input ?? '').split(/[,;\n]/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    const v = String(p).replace(/\s+/g, ' ').trim().slice(0, 60);
    if (v && !seen.has(v.toLowerCase())) {
      seen.add(v.toLowerCase());
      out.push(v);
    }
  }
  return out.slice(0, 40);
}

/**
 * The screening score. It uses only job-related inputs (skills, years of experience,
 * assessment results, interview scorecards) and never names, gender, age, religion, caste,
 * marital status, photos or addresses. It ranks applications for human review — it does not
 * decide anything.
 */
export function scoreApplication(input: ScoreInput, now = new Date()): ScoreBreakdown {
  const strengths: string[] = [];
  const weaknesses: string[] = [];
  const components: ScoreComponent[] = [];

  // --- skills ---
  const must = input.mustHave.map((s) => matchSkill(s, input.skills, input.resumeText));
  const nice = input.niceToHave.map((s) => matchSkill(s, input.skills, input.resumeText));
  const mustHit = must.filter((m) => m.matched).length;
  const niceHit = nice.filter((m) => m.matched).length;
  if (must.length === 0 && nice.length === 0) {
    components.push({ key: 'skills', label: 'Skills', weight: input.weights.skills, score: null, available: false, explanation: 'The vacancy lists no skills, so skills are not scored.' });
  } else {
    const mustPart = must.length ? mustHit / must.length : null;
    const nicePart = nice.length ? niceHit / nice.length : null;
    const score = mustPart !== null && nicePart !== null ? mustPart * 80 + nicePart * 20 : (mustPart ?? nicePart ?? 0) * 100;
    const bits: string[] = [];
    if (must.length) bits.push(`${mustHit} of ${must.length} must-have skills found`);
    if (nice.length) bits.push(`${niceHit} of ${nice.length} nice-to-have skills found`);
    components.push({
      key: 'skills',
      label: 'Skills',
      weight: input.weights.skills,
      score: round2(score),
      available: true,
      explanation: `${bits.join('; ')} (in the listed skills or the resume text). Must-have skills count for 80% of this part when both lists exist.`,
      mustHave: must,
      niceToHave: nice,
    });
    for (const m of must) (m.matched ? strengths : weaknesses).push(m.matched ? `Has must-have skill "${m.skill}" (${m.source === 'resume' ? 'found in resume' : 'listed in application'})` : `No evidence of must-have skill "${m.skill}" in the application or resume`);
    for (const m of nice) if (m.matched) strengths.push(`Has nice-to-have skill "${m.skill}"`);
    if (!input.resumeText) weaknesses.push('Resume text could not be read, so skills were matched against the application form only');
  }

  // --- experience ---
  const minExp = input.minExperienceYears;
  if (minExp === null || minExp <= 0) {
    components.push({ key: 'experience', label: 'Experience', weight: input.weights.experience, score: null, available: false, explanation: 'The vacancy sets no minimum experience, so experience is not scored.' });
  } else if (input.experienceYears === null) {
    components.push({ key: 'experience', label: 'Experience', weight: input.weights.experience, score: 0, available: true, explanation: `Years of experience were not provided (minimum is ${minExp}).` });
    weaknesses.push('Years of experience not provided');
  } else {
    const score = round2(Math.min(1, input.experienceYears / minExp) * 100);
    components.push({
      key: 'experience',
      label: 'Experience',
      weight: input.weights.experience,
      score,
      available: true,
      explanation: `${input.experienceYears} year(s) against a minimum of ${minExp}. Full marks at or above the minimum; proportional below it.`,
    });
    if (input.experienceYears >= minExp) strengths.push(`Meets the experience requirement (${input.experienceYears} of ${minExp} years)`);
    else weaknesses.push(`Below the experience requirement (${input.experienceYears} of ${minExp} years)`);
  }

  // --- assessment ---
  if (input.assessments.length === 0) {
    components.push({ key: 'assessment', label: 'Assessment', weight: input.weights.assessment, score: null, available: false, explanation: 'No assessment result is recorded yet.' });
  } else {
    const avg = round2(input.assessments.reduce((a, b) => a + b.percent, 0) / input.assessments.length);
    components.push({
      key: 'assessment',
      label: 'Assessment',
      weight: input.weights.assessment,
      score: avg,
      available: true,
      explanation: `Average of ${input.assessments.length} recorded assessment(s): ${input.assessments.map((a) => `${a.title} ${a.percent}%`).join(', ')}.`,
    });
    if (avg >= 70) strengths.push(`Strong assessment result (${avg}%)`);
    else if (avg < 50) weaknesses.push(`Low assessment result (${avg}%)`);
  }

  // --- interview ---
  if (input.interviews.length === 0) {
    components.push({ key: 'interview', label: 'Interview', weight: input.weights.interview, score: null, available: false, explanation: 'No completed interview scorecard is recorded yet.' });
  } else {
    const avgRating = input.interviews.reduce((a, b) => a + b.rating, 0) / input.interviews.length;
    const score = round2((avgRating / 5) * 100);
    components.push({
      key: 'interview',
      label: 'Interview',
      weight: input.weights.interview,
      score,
      available: true,
      explanation: `Average interviewer rating ${round2(avgRating)} of 5 from ${input.interviews.length} interview(s): ${input.interviews.map((i) => `${i.interviewer} ${i.rating}/5`).join(', ')}.`,
    });
    if (avgRating >= 4) strengths.push(`Rated ${round2(avgRating)}/5 in interviews`);
    else if (avgRating < 3) weaknesses.push(`Rated ${round2(avgRating)}/5 in interviews`);
  }

  const usable = components.filter((c) => c.available && c.score !== null && c.weight > 0);
  const weightSum = usable.reduce((a, c) => a + c.weight, 0);
  const total = weightSum > 0 ? round2(usable.reduce((a, c) => a + c.weight * (c.score as number), 0) / weightSum) : 0;
  const provisional = components.some((c) => (c.key === 'assessment' || c.key === 'interview') && !c.available && c.weight > 0);

  return {
    total,
    provisional,
    weights: input.weights,
    components,
    strengths,
    weaknesses,
    ignoredAttributes: IGNORED_ATTRIBUTES,
    note: 'This score only orders applications for human review. Parts with nothing recorded are left out and the remaining weights are re-scaled. No one is rejected by a score: a rejection needs a stated reason and the Founder\'s approval.',
    computedAt: now.toISOString(),
  };
}

// ------------------------------------------------------------ fairness check ------------------------------------------------------------

export interface FairnessFlag {
  category: 'age' | 'gender' | 'religion' | 'caste' | 'marital_status' | 'family' | 'disability' | 'appearance' | 'origin' | 'photo';
  /** `block` must be removed before publishing; `review` is shown to the approver as a risk. */
  severity: 'block' | 'review';
  field: string;
  match: string;
  advice: string;
}

const FAIRNESS_RULES: { category: FairnessFlag['category']; severity: FairnessFlag['severity']; re: RegExp; advice: string }[] = [
  { category: 'age', severity: 'block', re: /\b(age\s*(limit|bar|below|under|above|between|group|:)|aged?\s+\d{2}|(below|under|above|over|maximum|max\.?|minimum|min\.?)\s+\d{2}\s*(years?|yrs?)?\s*(of\s+age|old)|\d{2}\s*(-|to)\s*\d{2}\s*(years?|yrs?)\s*(of\s+age|old)|candidates?\s+(below|under|above|over)\s+\d{2}|young(er)?\s+(candidates?|people|person|men|women|graduates?|and)|youthful|digital native)\b/i, advice: 'Describe the skills or experience needed instead of an age or age range.' },
  { category: 'gender', severity: 'block', re: /\b((male|female|men|women|ladies|gents|girls?|boys?)\s+(only|candidates?|preferred|staff|applicants?)|only\s+(male|female|men|women|ladies|gents|girls|boys)|(male|female)\s*\/\s*(male|female)\s+only|salesman|salesgirl|office boy|housewife)\b/i, advice: 'Open the role to all genders and use a neutral job title.' },
  { category: 'religion', severity: 'block', re: /\b(hindus?|muslims?|christians?|sikhs?|jains?|buddhists?|religion|religious (background|belief))\b/i, advice: 'Religion is not a job requirement; remove it.' },
  { category: 'caste', severity: 'block', re: /\b(caste|sub-?caste|brahmins?|dalits?|gotra|community\s+(only|preferred|candidates?))\b/i, advice: 'Caste or community is not a job requirement; remove it.' },
  { category: 'marital_status', severity: 'block', re: /\b(unmarried|married|marital status|bachelors?(?!['’]s|s?\s+(degree|of|in)\b)|spinsters?|single\s+(men|women|candidates?|status|only))\b/i, advice: 'Marital status is not a job requirement; remove it.' },
  { category: 'family', severity: 'block', re: /\b(pregnan\w*|no (kids|children)|without (kids|children)|family planning|maternity)\b/i, advice: 'Family circumstances must not be a hiring condition; remove it.' },
  { category: 'disability', severity: 'review', re: /\b(able-?bodied|physically fit|no (disability|handicap)|handicapped)\b/i, advice: 'State the actual physical task (for example "lifts 20 kg cartons") only if the job truly needs it.' },
  { category: 'appearance', severity: 'block', re: /\b(good[- ]looking|fair (skin|complexion)|attractive|pleasing personality|smart looking|height\s*(above|minimum|min|:))\b/i, advice: 'Appearance is not a job requirement; describe the customer-service behaviour you need instead.' },
  { category: 'origin', severity: 'review', re: /\b(native speaker|mother tongue|locals? only|native of|north indians?|south indians?)\b/i, advice: 'Ask for the language level or location availability the job needs, not where a person is from.' },
  { category: 'photo', severity: 'review', re: /\b(photo(graph)?s?\s+(required|mandatory|must)|attach (a |your )?(recent )?photo(graph)?|with (a |recent )?photo(graph)?)\b/i, advice: 'Do not ask for photographs with applications; screening here never uses them.' },
];

/** Scan job-description text for wording that discriminates on protected attributes. */
export function fairnessCheck(parts: { field: string; text: string | null | undefined }[]): FairnessFlag[] {
  const flags: FairnessFlag[] = [];
  for (const part of parts) {
    const text = String(part.text ?? '');
    if (!text.trim()) continue;
    for (const rule of FAIRNESS_RULES) {
      const re = new RegExp(rule.re.source, 'gi');
      const seen = new Set<string>();
      for (const m of text.matchAll(re)) {
        const match = m[0].trim();
        if (seen.has(match.toLowerCase())) continue;
        seen.add(match.toLowerCase());
        flags.push({ category: rule.category, severity: rule.severity, field: part.field, match, advice: rule.advice });
      }
    }
  }
  return flags;
}

// ------------------------------------------------------------ job description draft ------------------------------------------------------------

export interface JdInput {
  title: string;
  department: string;
  location: string;
  employmentType: string;
  openings: number;
  mustHave: string[];
  niceToHave: string[];
  minExperienceYears: number | null;
  education: string | null;
  salaryText: string | null;
}

export const EMPLOYMENT_TYPE_LABELS: Record<string, string> = {
  full_time: 'Full-time',
  part_time: 'Part-time',
  contract: 'Contract',
  internship: 'Internship',
  temporary: 'Temporary',
};

/**
 * Template-based job-description draft built only from the structured requirements.
 * It is a starting point for a person to edit — it adds no claims about the company.
 */
export function draftJobDescription(v: JdInput, companyName: string): string {
  const lines: string[] = [];
  lines.push(`${v.title} — ${companyName}`);
  lines.push('');
  lines.push(`${companyName} is looking for ${v.openings > 1 ? `${v.openings} people` : 'a person'} to join the ${v.department} team as ${v.title}${v.location ? ` in ${v.location}` : ''}. This is a ${(EMPLOYMENT_TYPE_LABELS[v.employmentType] ?? v.employmentType).toLowerCase()} role.`);
  lines.push('');
  lines.push('What you will do');
  lines.push('- [Describe the three or four main responsibilities of this role]');
  lines.push('');
  if (v.mustHave.length || v.minExperienceYears || v.education) {
    lines.push('What you need');
    for (const s of v.mustHave) lines.push(`- ${s}`);
    if (v.minExperienceYears) lines.push(`- At least ${v.minExperienceYears} year(s) of relevant experience`);
    if (v.education) lines.push(`- Education: ${v.education}`);
    lines.push('');
  }
  if (v.niceToHave.length) {
    lines.push('Good to have');
    for (const s of v.niceToHave) lines.push(`- ${s}`);
    lines.push('');
  }
  if (v.salaryText) {
    lines.push(`Salary range: ${v.salaryText}`);
    lines.push('');
  }
  lines.push('How we select');
  lines.push('- Applications are compared only on job-related criteria: skills, experience, the role assessment and a structured interview.');
  lines.push('- Every applicant can ask for a review or correct their information.');
  lines.push('');
  lines.push('We welcome applications from all qualified people.');
  return lines.join('\n');
}
