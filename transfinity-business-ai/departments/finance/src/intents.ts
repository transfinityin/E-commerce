import { formatMoney } from '@transfinity/shared';
import type { RuleIntent } from '@transfinity/ai-core';
import type { PeriodName } from './ledger';

type Ctx = Parameters<RuleIntent['handle']>[0];

const PROFIT = ['profit', 'loss', 'லாப', 'இலாப', 'நஷ்ட', 'இழப்பு'];

/** Period named in the question (English or Tamil); undefined when none is named. */
function periodIn(text: string): PeriodName | undefined {
  const t = text.toLowerCase();
  if (/last month|previous month|கடந்த மாத|சென்ற மாத|போன மாத/.test(t)) return 'last_month';
  if (/last year|previous year|கடந்த ஆண்டு|சென்ற ஆண்டு|கடந்த வருட/.test(t)) return 'last_year';
  if (/yesterday|நேற்று/.test(t)) return 'yesterday';
  if (/this year|annual|yearly|இந்த ஆண்டு|இந்த வருட|ஆண்டு/.test(t)) return 'this_year';
  if (/this week|weekly|இந்த வார/.test(t)) return 'this_week';
  if (/today|இன்று|இன்றைய/.test(t)) return 'today';
  if (/month|மாத/.test(t)) return 'this_month';
  return undefined;
}

const gapLines = (ctx: Ctx, gaps: string[] | undefined): string =>
  gaps?.length ? `\n${ctx.lang === 'ta' ? 'கிடைக்காத / சேர்க்கப்படாத தரவு' : 'Missing or not included'}:\n${gaps.map((g) => `• ${g}`).join('\n')}` : '';

export const intents: RuleIntent[] = [
  {
    id: 'finance.today_profit',
    department: 'finance',
    description: "Today's profit from the recorded ledger",
    examples: ["What is today's profit?", 'இன்றைய லாபம் என்ன?'],
    match: [PROFIT, ['today', 'இன்று', 'இன்றைய']],
    async handle(ctx) {
      const res = await ctx.callTool<any>('finance.get_today_profit');
      const p = res.data;
      const m = (n: number) => formatMoney(n, ctx.company.currency);
      const ta = ctx.lang === 'ta';
      if (p.incomeCount === 0 && p.expenseCount === 0) {
        return {
          answer: ta
            ? `இன்று (${p.date}) வருமானமோ செலவோ எதுவும் பதிவு செய்யப்படவில்லை, எனவே இன்றைய லாபத்தைக் கூற முடியாது. நிதி → பரிவர்த்தனைகள் பகுதியில் பதிவு செய்யுங்கள்.${p.unverified.count ? `\n• ${p.unverified.count} தற்காலிக (உறுதிப்படுத்தப்படாத) பதிவு(கள்) கணக்கில் சேர்க்கப்படவில்லை.` : ''}`
            : `No income or expenses are recorded for today (${p.date}), so I cannot state today's profit. Record them in Finance → Transactions.${p.unverified.count ? `\n• ${p.unverified.count} provisional (unverified) entr${p.unverified.count === 1 ? 'y is' : 'ies are'} not counted.` : ''}`,
        };
      }
      const word = p.netProfit < 0 ? (ta ? 'நஷ்டம்' : 'loss') : ta ? 'லாபம்' : 'profit';
      const head = ta
        ? `இன்றைய ${word} (${p.date}): ${m(Math.abs(p.netProfit))} — வருமானம் ${m(p.revenue)}, செலவுகள் ${m(p.expenses)} (உறுதிப்படுத்தப்பட்ட பதிவுகளின் அடிப்படையில், வரி நீங்கலாக).`
        : `Today's ${word} (${p.date}): ${m(Math.abs(p.netProfit))} — income ${m(p.revenue)} less expenses ${m(p.expenses)} (verified ledger entries, excluding recorded tax).`;
      const caution =
        p.expenseCount === 0
          ? ta
            ? '\nகவனம்: இன்று செலவுகள் பதிவாகவில்லை; உண்மையான லாபம் இதைவிடக் குறைவாக இருக்கலாம்.'
            : '\nCaution: no expenses are recorded today, so the real profit may be lower than this.'
          : '';
      return { answer: `${head}${caution}${gapLines(ctx, res.dataGaps)}` };
    },
  },
  {
    id: 'finance.expenses_increased',
    department: 'finance',
    description: 'Which expense categories increased compared with the previous period',
    examples: ['Which expenses increased?', 'எந்த செலவுகள் அதிகரித்தன?'],
    match: [
      ['expense', 'expenses', 'spending', 'costs', 'செலவு'],
      ['increase', 'went up', 'gone up', 'higher', 'rose', 'rising', 'grew', 'அதிகரி', 'உயர்', 'கூடி'],
    ],
    async handle(ctx) {
      const res = await ctx.callTool<any>('finance.compare_expenses', { period: periodIn(ctx.text) ?? 'this_month' });
      const c = res.data;
      const m = (n: number) => formatMoney(n, ctx.company.currency);
      const ta = ctx.lang === 'ta';
      const span = `${c.current.from} → ${c.current.to} vs ${c.previous.from} → ${c.previous.to}`;
      if (c.current.total === 0 && c.previous.total === 0) {
        return { answer: ta ? `இந்தக் காலத்திற்கு (${span}) செலவுகள் எதுவும் பதிவாகவில்லை, எனவே ஒப்பிட முடியாது. நிதி → பரிவர்த்தனைகள் பகுதியில் செலவுகளைப் பதிவு செய்யுங்கள்.` : `No expenses are recorded for either period (${span}), so there is nothing to compare. Record expenses in Finance → Transactions.` };
      }
      if (c.increased.length === 0) {
        return {
          answer:
            (ta
              ? `எந்தச் செலவு வகையும் அதிகரிக்கவில்லை (${span}). மொத்தச் செலவு: ${m(c.current.total)} (முன்பு ${m(c.previous.total)}).`
              : `No expense category increased (${span}). Total expenses: ${m(c.current.total)} (previously ${m(c.previous.total)}).`) + gapLines(ctx, res.dataGaps),
        };
      }
      const lines = c.increased.slice(0, 8).map((i: any) =>
        i.direction === 'new'
          ? `• ${i.category}: ${m(i.current)} (${ta ? 'புதிய செலவு — முந்தைய காலத்தில் இல்லை' : 'new — nothing in the earlier period'})`
          : `• ${i.category}: ${m(i.previous)} → ${m(i.current)} (+${m(i.change)}, +${i.changePct}%)`,
      );
      const head = ta ? `அதிகரித்த செலவுகள் (${span}):` : `Expenses that increased (${span}):`;
      const total = ta
        ? `மொத்தச் செலவு: ${m(c.previous.total)} → ${m(c.current.total)}${c.totalChangePct !== null ? ` (${c.totalChangePct > 0 ? '+' : ''}${c.totalChangePct}%)` : ''}.`
        : `Total expenses: ${m(c.previous.total)} → ${m(c.current.total)}${c.totalChangePct !== null ? ` (${c.totalChangePct > 0 ? '+' : ''}${c.totalChangePct}%)` : ''}.`;
      return {
        answer: `${head}\n${lines.join('\n')}\n${total}${gapLines(ctx, res.dataGaps)}`,
        recommendations: c.increased.slice(0, 3).map((i: any) => `Review ${i.category} spending (${i.direction === 'new' ? 'new this period' : `up ${i.changePct}%`}).`),
      };
    },
  },
  {
    id: 'finance.cash_position',
    department: 'finance',
    description: 'Cash balance, cash flow this month and runway',
    examples: ['What is our cash position?', 'நமது பண நிலை என்ன?'],
    match: [['cash position', 'cash flow', 'cashflow', 'cash balance', 'bank balance', 'cash in hand', 'how much cash', 'runway', 'பண நிலை', 'பணப்புழக்க', 'ரொக்க', 'கையிருப்பு', 'வங்கி இருப்பு']],
    async handle(ctx) {
      const res = await ctx.callTool<any>('finance.get_cash_position');
      const d = res.data;
      const m = (n: number) => formatMoney(n, ctx.company.currency);
      const ta = ctx.lang === 'ta';
      const mtd = d.monthToDate;
      const parts: string[] = [];
      if (d.known) {
        parts.push(ta ? `பண இருப்பு (${d.asOf}): ${m(d.cashBalance)} — ${d.accounts.length} கணக்கு(கள்).` : `Cash balance as of ${d.asOf}: ${m(d.cashBalance)} across ${d.accounts.length} account(s).`);
        parts.push(...d.accounts.slice(0, 6).map((a: any) => `• ${a.name}: ${m(a.balance)}`));
      } else {
        parts.push(ta ? 'பண இருப்பு தெரியவில்லை: தொடக்க இருப்புடன் எந்தக் கணக்கும் பதிவு செய்யப்படவில்லை.' : 'The cash balance is unknown: no account with an opening balance is recorded.');
      }
      if (mtd.transactions > 0) {
        parts.push(ta ? `இந்த மாதப் பணப்புழக்கம் (${mtd.from} → ${mtd.to}): வரவு ${m(mtd.inflow)}, செலவு ${m(mtd.outflow)}, நிகரம் ${m(mtd.net)}.` : `Cash flow this month (${mtd.from} → ${mtd.to}): in ${m(mtd.inflow)}, out ${m(mtd.outflow)}, net ${m(mtd.net)}.`);
      } else {
        parts.push(ta ? 'இந்த மாதம் பணப் பரிவர்த்தனைகள் எதுவும் பதிவாகவில்லை.' : 'No cash movements are recorded this month.');
      }
      if (d.committedOutflow > 0) parts.push(ta ? `அனுமதிக்கப்பட்டு, வங்கியில் செலுத்த வேண்டியவை: ${m(d.committedOutflow)} (இன்னும் இருப்பிலிருந்து கழிக்கப்படவில்லை).` : `Approved but not yet confirmed as paid: ${m(d.committedOutflow)} (not yet deducted from the balance).`);
      if (d.runway.known && d.runway.runwayMonths !== null) {
        parts.push(
          ta
            ? `மதிப்பீடு (உறுதியான தரவு அல்ல): மாதம் சராசரி ${m(d.runway.monthlyBurn)} குறைவதால், பணம் சுமார் ${d.runway.runwayMonths} மாதங்களுக்குப் போதும்.`
            : `Estimate (not a recorded fact): at the average burn of ${m(d.runway.monthlyBurn)} a month (${d.runway.basisMonths.join(', ')}), cash lasts about ${d.runway.runwayMonths} month(s).`,
        );
      }
      const gaps = (res.dataGaps ?? []).filter((g) => !/No verified cash movements/.test(g));
      return { answer: `${parts.join('\n')}${gapLines(ctx, gaps)}` };
    },
  },
  {
    id: 'finance.profit_loss',
    department: 'finance',
    description: 'Profit and loss statement for a period',
    examples: ['Show profit and loss for this month', 'இந்த மாத லாப நஷ்ட அறிக்கையைக் காட்டு'],
    match: [
      ['profit and loss', 'profit & loss', 'profit/loss', 'p&l', 'income statement', 'லாப நஷ்ட', ...PROFIT],
      ['month', 'year', 'week', 'yesterday', 'annual', 'statement', 'profit and loss', 'profit & loss', 'p&l', 'மாத', 'ஆண்டு', 'வருட', 'வார', 'நேற்று', 'லாப நஷ்ட'],
    ],
    async handle(ctx) {
      const res = await ctx.callTool<any>('finance.get_profit_loss', { period: periodIn(ctx.text) ?? 'this_month' });
      const p = res.data;
      const m = (n: number) => formatMoney(n, ctx.company.currency);
      const ta = ctx.lang === 'ta';
      if (p.incomeCount === 0 && p.expenseCount === 0) {
        return {
          answer: ta
            ? `${p.from} முதல் ${p.to} வரை வருமானமோ செலவோ எதுவும் பதிவாகவில்லை, எனவே லாப நஷ்ட அறிக்கை இல்லை. நிதி → பரிவர்த்தனைகள் பகுதியில் பதிவு செய்யுங்கள் அல்லது CSV இறக்குமதி செய்யுங்கள்.`
            : `No income or expenses are recorded for ${p.label}, so there is no profit and loss to report. Record them in Finance → Transactions or import a CSV.`,
        };
      }
      const cats = (p.byCategory as any[]).filter((c) => c.type === 'expense').slice(0, 5).map((c) => `   • ${c.category}: ${m(c.total)}`);
      const result = p.netProfit < 0 ? (ta ? 'நிகர நஷ்டம்' : 'Net loss') : ta ? 'நிகர லாபம்' : 'Net profit';
      const lines = ta
        ? [
            `லாப நஷ்ட அறிக்கை — ${p.from} முதல் ${p.to} வரை (உறுதிப்படுத்தப்பட்ட பதிவுகள், வரி நீங்கலாக):`,
            `வருவாய்: ${m(p.revenue)}`,
            `நேரடிச் செலவுகள்: ${m(p.directCosts)}`,
            `மொத்த லாபம்: ${m(p.grossProfit)}`,
            `இயக்கச் செலவுகள்: ${m(p.operatingExpenses)}`,
            ...cats,
            `${result}: ${m(Math.abs(p.netProfit))}${p.marginPct !== null ? ` (${p.marginPct}%)` : ''}`,
          ]
        : [
            `Profit and loss — ${p.label} (verified ledger entries, excluding recorded tax):`,
            `Revenue: ${m(p.revenue)}${p.refunds ? ` (after refunds of ${m(p.refunds)})` : ''}`,
            `Direct costs: ${m(p.directCosts)}`,
            `Gross profit: ${m(p.grossProfit)}`,
            `Operating expenses: ${m(p.operatingExpenses)}`,
            ...cats,
            `${result}: ${m(Math.abs(p.netProfit))}${p.marginPct !== null ? ` (margin ${p.marginPct}%)` : ''}`,
            `Tax collected ${m(p.taxCollected)}, tax paid on purchases ${m(p.taxPaid)}.`,
          ];
      return { answer: `${lines.join('\n')}${gapLines(ctx, res.dataGaps)}` };
    },
  },
  {
    id: 'finance.overdue_invoices',
    department: 'finance',
    description: 'Invoices that are past their due date and unpaid',
    examples: ['Any overdue invoices?', 'நிலுவையில் உள்ள விலைப்பட்டியல்கள் உள்ளதா?'],
    match: [
      ['invoice', 'invoices', 'receivable', 'receivables', 'விலைப்பட்டியல்', 'இன்வாய்ஸ்', 'பில்'],
      ['overdue', 'unpaid', 'outstanding', 'not paid', 'past due', 'pending', 'நிலுவை', 'தாமத', 'செலுத்தப்படாத'],
    ],
    async handle(ctx) {
      const res = await ctx.callTool<any>('finance.get_overdue_invoices');
      const d = res.data;
      const m = (n: number) => formatMoney(n, ctx.company.currency);
      const ta = ctx.lang === 'ta';
      if (d.invoicesRecorded === 0) {
        return { answer: ta ? 'விலைப்பட்டியல்கள் எதுவும் பதிவு செய்யப்படவில்லை. நிதி → விலைப்பட்டியல்கள் பகுதியில் உருவாக்குங்கள்.' : 'No invoices are recorded yet, so I cannot tell whether anything is overdue. Create invoices in Finance → Invoices.' };
      }
      if (d.overdue.length === 0) {
        return {
          answer: ta
            ? `தாமதமான விலைப்பட்டியல்கள் எதுவும் இல்லை. வசூலிக்க வேண்டியவை: ${d.openInvoices} விலைப்பட்டியல்(கள்), ${m(d.openAmount)}.`
            : `No invoices are overdue. Still to be collected (not yet due): ${d.openInvoices} invoice(s) worth ${m(d.openAmount)}.`,
        };
      }
      const lines = d.overdue.slice(0, 10).map((i: any) => `• ${i.number} — ${i.customerName}: ${m(i.total)}, ${ta ? `${i.daysOverdue} நாட்கள் தாமதம் (கெடு ${i.dueDate})` : `${i.daysOverdue} day(s) overdue (due ${i.dueDate})`}`);
      return {
        answer: `${ta ? `${d.overdue.length} விலைப்பட்டியல்(கள்) தாமதமாக உள்ளன, மொத்தம் ${m(d.overdueTotal)}:` : `${d.overdue.length} invoice(s) are overdue, ${m(d.overdueTotal)} in total:`}\n${lines.join('\n')}`,
        recommendations: ['Follow up the overdue invoices. A reminder to a customer is an external message and needs your approval.'],
      };
    },
  },
  {
    id: 'finance.budget_status',
    department: 'finance',
    description: 'Budget used and remaining per category this month',
    examples: ['How much budget is left this month?', 'இந்த மாத பட்ஜெட் நிலை என்ன?'],
    match: [['budget', 'budgets', 'பட்ஜெட்', 'வரவு செலவுத் திட்ட']],
    async handle(ctx) {
      const res = await ctx.callTool<any>('finance.get_budget_status');
      const d = res.data;
      const m = (n: number) => formatMoney(n, ctx.company.currency);
      const ta = ctx.lang === 'ta';
      if (d.budgets.length === 0) {
        return { answer: ta ? `${d.month} மாதத்திற்கு பட்ஜெட் எதுவும் அமைக்கப்படவில்லை. நிதி → பட்ஜெட் பகுதியில் முன்மொழியுங்கள் (நிறுவனரின் அனுமதி தேவை).` : `No budgets are set for ${d.month}. Propose them in Finance → Budgets (each one needs the Founder's approval).` };
      }
      const lines = d.budgets.map((b: any) => `• ${b.category}: ${m(b.spent)} / ${m(b.budget)} — ${b.overBudget ? (ta ? `${m(-b.remaining)} அதிகம்` : `over by ${m(-b.remaining)}`) : ta ? `${m(b.remaining)} மீதம்` : `${m(b.remaining)} left`}`);
      return { answer: `${ta ? `${d.month} பட்ஜெட் நிலை (செலவு / பட்ஜெட்):` : `Budget status for ${d.month} (spent / budget):`}\n${lines.join('\n')}` };
    },
  },
  {
    id: 'finance.forecast',
    department: 'finance',
    description: 'Estimated revenue, expenses and profit for the coming months',
    examples: ['Forecast our profit for the next 3 months', 'அடுத்த மாதங்களுக்கான லாப முன்கணிப்பு என்ன?'],
    match: [
      ['forecast', 'projection', 'projected', 'predict', 'முன்கணிப்பு', 'கணிப்பு'],
      ['profit', 'revenue', 'expense', 'income', 'cash', 'financial', 'finance', 'லாப', 'வருவாய்', 'வருமான', 'செலவு', 'நிதி'],
    ],
    async handle(ctx) {
      const res = await ctx.callTool<any>('finance.forecast', { months: 3 });
      const f = res.data;
      const m = (n: number) => formatMoney(n, ctx.company.currency);
      const ta = ctx.lang === 'ta';
      if (!f.ok) {
        return { answer: ta ? `முன்கணிப்பு செய்ய முடியாது: குறைந்தது 3 முழு மாதங்களின் பதிவுகள் தேவை; தற்போது ${f.monthsAvailable} மட்டுமே உள்ளன. நான் ஊகிக்க மாட்டேன்.` : `I cannot forecast yet: ${f.reason} I will not guess.` };
      }
      const lines = f.projections.map((p: any) => `• ${p.month}: ${ta ? 'வருவாய்' : 'revenue'} ${m(p.revenue)}, ${ta ? 'செலவு' : 'expenses'} ${m(p.expenses)}, ${ta ? 'லாபம்' : 'profit'} ${m(p.profit)}`);
      return {
        answer: `${ta ? `மதிப்பீடு மட்டுமே (பதிவான உண்மை அல்ல) — ${f.monthsAvailable} மாதப் பதிவுகளின் அடிப்படையில்:` : `ESTIMATE only (not a recorded fact) — ${f.methodNote} Confidence: ${f.confidence}.`}\n${lines.join('\n')}${gapLines(ctx, res.dataGaps)}`,
      };
    },
  },
];
