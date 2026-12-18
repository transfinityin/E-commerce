import type { DepartmentUi, UiField } from '@transfinity/shared';
import { HIGH_RISK_SCORE, OPP_STAGES, OPP_TYPES, RISK_CATEGORIES } from './schemas';

const label = (v: string) => v.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const options = (values: readonly string[]) => values.map((v) => ({ value: v, label: label(v) }));
const scale: UiField['options'] = [1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: String(n) }));

const riskFields: UiField[] = [
  { key: 'title', label: 'Risk', type: 'text', required: true, placeholder: 'Main supplier stops delivering' },
  { key: 'description', label: 'What could happen and why', type: 'textarea' },
  { key: 'category', label: 'Category', type: 'select', options: options(RISK_CATEGORIES), defaultValue: 'operational' },
  { key: 'likelihood', label: 'Likelihood (1 rare – 5 almost certain)', type: 'select', options: scale, required: true },
  { key: 'impact', label: 'Impact (1 minor – 5 severe)', type: 'select', options: scale, required: true },
  { key: 'mitigationPlan', label: 'Mitigation plan', type: 'textarea' },
  { key: 'owner', label: 'Owner', type: 'text' },
  { key: 'reviewDate', label: 'Next review date', type: 'date' },
];

const ncrFields: UiField[] = [
  { key: 'title', label: 'Non-conformance', type: 'text', required: true },
  { key: 'description', label: 'What was found', type: 'textarea' },
  { key: 'severity', label: 'Severity', type: 'select', options: options(['minor', 'major', 'critical']), defaultValue: 'minor' },
  { key: 'rootCause', label: 'Root cause', type: 'textarea' },
  { key: 'correctiveAction', label: 'Corrective action', type: 'textarea' },
  { key: 'preventiveAction', label: 'Preventive action', type: 'textarea' },
  { key: 'owner', label: 'Owner', type: 'text' },
  { key: 'dueDate', label: 'Due date', type: 'date' },
];

const opportunityFields: UiField[] = [
  { key: 'organisation', label: 'Organisation', type: 'text', required: true },
  { key: 'oppType', label: 'Type', type: 'select', options: options(OPP_TYPES), defaultValue: 'partnership' },
  { key: 'stage', label: 'Stage', type: 'select', options: options(OPP_STAGES), defaultValue: 'identified' },
  { key: 'estimatedValue', label: 'Estimated value (your estimate)', type: 'money' },
  { key: 'contactName', label: 'Contact person', type: 'text' },
  { key: 'contactEmail', label: 'Contact email', type: 'email' },
  { key: 'contactPhone', label: 'Contact phone', type: 'phone' },
  { key: 'nextStep', label: 'Next step', type: 'text' },
  { key: 'nextStepDate', label: 'Next step date', type: 'date' },
  { key: 'owner', label: 'Owner', type: 'text' },
  { key: 'notes', label: 'Notes', type: 'textarea' },
];

export const ui: DepartmentUi = {
  resources: [
    {
      key: 'risks',
      title: 'Risk register',
      description: `Score = likelihood × impact (out of 25). Accepting a risk scored ${HIGH_RISK_SCORE} or more is a Founder decision.`,
      list: {
        path: '/risk/risks',
        columns: [
          { key: 'title', label: 'Risk' },
          { key: 'category', label: 'Category', format: 'badge' },
          { key: 'likelihood', label: 'Likelihood', format: 'number' },
          { key: 'impact', label: 'Impact', format: 'number' },
          { key: 'score', label: 'Score', format: 'number' },
          { key: 'level', label: 'Level', format: 'badge' },
          { key: 'status', label: 'Status', format: 'badge' },
          { key: 'has_mitigation', label: 'Mitigation plan', format: 'boolean' },
          { key: 'owner', label: 'Owner' },
          { key: 'review_date', label: 'Review', format: 'date' },
          { key: 'source_department', label: 'Raised by', format: 'badge' },
          { key: 'acceptance_pending', label: 'Waiting for Founder', format: 'boolean' },
        ],
        filters: [{ key: 'status', label: 'Status', type: 'select', options: options(['open', 'mitigating', 'accepted', 'closed']) }],
        emptyText: 'No risks recorded yet.',
      },
      create: { path: '/risk/risks', label: 'Add risk', fields: riskFields },
      detail: { path: '/risk/risks/:id' },
      rowActions: [
        { key: 'edit', label: 'Update', method: 'PATCH', path: '/risk/risks/:id', fields: riskFields.map((f) => ({ ...f, required: false, defaultValue: undefined })) },
        { key: 'mitigating', label: 'Mark mitigating', method: 'PATCH', path: '/risk/risks/:id', fields: [{ key: 'status', label: 'Status', type: 'select', options: options(['mitigating']), defaultValue: 'mitigating', required: true }, { key: 'mitigationPlan', label: 'Mitigation plan', type: 'textarea' }], showWhen: { field: 'status', in: ['open'] } },
        {
          key: 'accept', label: 'Accept risk', method: 'POST', path: '/risk/risks/:id/accept', approval: true,
          fields: [{ key: 'rationale', label: 'Why accept this risk?', type: 'textarea', required: true }, { key: 'reviewDate', label: 'Review again on', type: 'date' }],
          confirm: `Risks scored ${HIGH_RISK_SCORE} or more are sent to the Founder for a Yes/No. Lower risks are marked accepted now.`,
          showWhen: { field: 'status', in: ['open', 'mitigating'] },
        },
        { key: 'close', label: 'Close', method: 'PATCH', path: '/risk/risks/:id', fields: [{ key: 'status', label: 'Status', type: 'select', options: options(['closed']), defaultValue: 'closed', required: true }], confirm: 'Close this risk? It no longer applies.', showWhen: { field: 'status', in: ['open', 'mitigating', 'accepted'] } },
        { key: 'reopen', label: 'Re-open', method: 'PATCH', path: '/risk/risks/:id', fields: [{ key: 'status', label: 'Status', type: 'select', options: options(['open']), defaultValue: 'open', required: true }], showWhen: { field: 'status', in: ['closed', 'accepted'] } },
      ],
    },
    {
      key: 'quality-checks',
      title: 'Quality checks',
      description: 'Inspection records. The defect rate is always computed from these records.',
      roles: ['founder', 'admin', 'manager', 'employee'],
      list: {
        path: '/risk/quality/checks',
        columns: [
          { key: 'check_date', label: 'Date', format: 'date' },
          { key: 'subject', label: 'What was checked' },
          { key: 'reference', label: 'Batch / ref' },
          { key: 'sample_size', label: 'Sample', format: 'number' },
          { key: 'defects', label: 'Defects', format: 'number' },
          { key: 'defect_rate_pct', label: 'Defect rate', format: 'percent' },
          { key: 'result', label: 'Result', format: 'badge' },
          { key: 'inspector', label: 'Inspector' },
        ],
        filters: [{ key: 'result', label: 'Result', type: 'select', options: options(['pass', 'fail']) }, { key: 'from', label: 'From', type: 'date' }, { key: 'to', label: 'To', type: 'date' }],
        emptyText: 'No quality checks recorded yet.',
      },
      create: {
        path: '/risk/quality/checks',
        label: 'Record check',
        roles: ['founder', 'admin', 'manager', 'employee'],
        fields: [
          { key: 'subject', label: 'What was checked', type: 'text', required: true },
          { key: 'reference', label: 'Batch / reference', type: 'text' },
          { key: 'checkDate', label: 'Date', type: 'date', help: 'Defaults to today.' },
          { key: 'sampleSize', label: 'Units inspected', type: 'number', required: true },
          { key: 'defects', label: 'Defects found', type: 'number', required: true, defaultValue: 0 },
          { key: 'result', label: 'Result', type: 'select', options: options(['pass', 'fail']), required: true },
          { key: 'inspector', label: 'Inspector', type: 'text' },
          { key: 'notes', label: 'Notes', type: 'textarea' },
        ],
      },
      rowActions: [{ key: 'delete', label: 'Remove', method: 'DELETE', path: '/risk/quality/checks/:id', confirm: 'Remove this check record? Use this only to correct a wrong entry.', style: 'danger', roles: ['founder', 'admin', 'manager'] }],
    },
    {
      key: 'defect-rate',
      title: 'Defect rate by month',
      description: 'Defects ÷ units inspected for each month that has inspection records.',
      roles: ['founder', 'admin', 'manager', 'employee'],
      list: {
        path: '/risk/quality/defect-rate',
        columns: [
          { key: 'period', label: 'Month' },
          { key: 'checks', label: 'Checks', format: 'number' },
          { key: 'sample_size', label: 'Units inspected', format: 'number' },
          { key: 'defects', label: 'Defects', format: 'number' },
          { key: 'defect_rate_pct', label: 'Defect rate', format: 'percent' },
          { key: 'failed', label: 'Failed checks', format: 'number' },
        ],
        emptyText: 'No inspection records in the last six months.',
      },
    },
    {
      key: 'ncrs',
      title: 'Non-conformances & corrective actions',
      description: 'Each non-conformance carries its corrective / preventive action (CAPA), owner, due date and effectiveness check. The owner is a label; to give an employee a task use HR → Tasks (Founder approval).',
      roles: ['founder', 'admin', 'manager', 'employee'],
      list: {
        path: '/risk/quality/ncrs',
        columns: [
          { key: 'title', label: 'Non-conformance' },
          { key: 'severity', label: 'Severity', format: 'badge' },
          { key: 'status', label: 'Status', format: 'badge' },
          { key: 'owner', label: 'Owner' },
          { key: 'due_date', label: 'Due', format: 'date' },
          { key: 'overdue', label: 'Overdue', format: 'boolean' },
          { key: 'check_subject', label: 'From check' },
          { key: 'verified_on', label: 'Verified', format: 'date' },
        ],
        filters: [{ key: 'status', label: 'Status', type: 'select', options: options(['open', 'in_progress', 'implemented', 'verified', 'closed']) }],
        emptyText: 'No non-conformances recorded.',
      },
      create: { path: '/risk/quality/ncrs', label: 'Record non-conformance', roles: ['founder', 'admin', 'manager'], fields: [...ncrFields, { key: 'checkId', label: 'Related quality check', type: 'select', optionsFrom: { path: '/risk/quality/checks', valueKey: 'id', labelKey: 'subject' } }] },
      detail: { path: '/risk/quality/ncrs/:id' },
      rowActions: [
        { key: 'edit', label: 'Update', method: 'PATCH', path: '/risk/quality/ncrs/:id', roles: ['founder', 'admin', 'manager'], fields: [...ncrFields.map((f) => ({ ...f, required: false, defaultValue: undefined })), { key: 'status', label: 'Status', type: 'select', options: options(['open', 'in_progress', 'implemented', 'closed']) }] },
        {
          key: 'verify', label: 'Verify effectiveness', method: 'POST', path: '/risk/quality/ncrs/:id/verify', roles: ['founder', 'admin', 'manager'],
          fields: [{ key: 'effective', label: 'The corrective action worked', type: 'boolean', required: true, defaultValue: true }, { key: 'note', label: 'How it was verified', type: 'textarea', required: true }, { key: 'verifiedOn', label: 'Verified on', type: 'date' }],
          showWhen: { field: 'status', in: ['implemented'] },
        },
      ],
    },
    {
      key: 'opportunities',
      title: 'Opportunities & partnerships',
      description: 'Business-development pipeline. Estimated values are your own estimates, not confirmed revenue. Messages to a prospective partner need the Founder’s approval.',
      list: {
        path: '/risk/opportunities',
        columns: [
          { key: 'organisation', label: 'Organisation' },
          { key: 'opp_type', label: 'Type', format: 'badge' },
          { key: 'stage', label: 'Stage', format: 'badge' },
          { key: 'estimated_value', label: 'Est. value', format: 'money' },
          { key: 'next_step', label: 'Next step' },
          { key: 'next_step_date', label: 'Next step date', format: 'date' },
          { key: 'owner', label: 'Owner' },
          { key: 'stale', label: 'Stale', format: 'boolean' },
          { key: 'outreach_pending', label: 'Outreach waiting for Founder', format: 'boolean' },
        ],
        filters: [{ key: 'stage', label: 'Stage', type: 'select', options: options(OPP_STAGES) }],
        emptyText: 'No opportunities recorded yet.',
      },
      create: { path: '/risk/opportunities', label: 'Add opportunity', fields: opportunityFields },
      detail: { path: '/risk/opportunities/:id' },
      rowActions: [
        { key: 'edit', label: 'Update', method: 'PATCH', path: '/risk/opportunities/:id', fields: opportunityFields.map((f) => ({ ...f, required: false, defaultValue: undefined })) },
        {
          key: 'outreach', label: 'Send outreach', method: 'POST', path: '/risk/opportunities/:id/outreach', approval: true, style: 'primary',
          fields: [
            { key: 'channel', label: 'Channel', type: 'select', options: [{ value: 'email', label: 'Email' }, { value: 'whatsapp', label: 'WhatsApp' }], required: true, defaultValue: 'email' },
            { key: 'to', label: 'To (leave empty to use the recorded contact)', type: 'text' },
            { key: 'subject', label: 'Subject', type: 'text' },
            { key: 'body', label: 'Message', type: 'textarea', required: true },
          ],
          showWhen: { field: 'is_open', in: [true] },
        },
      ],
    },
    {
      key: 'outreach',
      title: 'Outreach sent',
      description: 'Messages to prospective partners that the Founder approved. Delivery status comes from the outbox ("simulated" means no email / WhatsApp provider is configured and nothing left this server).',
      list: {
        path: '/risk/outreach',
        columns: [
          { key: 'created_at', label: 'Approved and queued', format: 'datetime' },
          { key: 'organisation', label: 'Organisation' },
          { key: 'channel', label: 'Channel', format: 'badge' },
          { key: 'to_address', label: 'To' },
          { key: 'subject', label: 'Subject' },
          { key: 'delivery_status', label: 'Delivery', format: 'badge' },
        ],
        emptyText: 'No outreach has been approved yet.',
      },
    },
  ],
};
