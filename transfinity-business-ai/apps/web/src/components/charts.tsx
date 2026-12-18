'use client';

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Table2 } from 'lucide-react';
import type { DashboardSpec } from '@transfinity/shared/client';
import { cx, fmtAny, fmtCompact, fmtNumber, humanize } from '@/lib/format';

/**
 * Hand-written, dependency-free SVG charts for the generic dashboard contract
 * (`DashboardSpec.charts`: line | bar | pie).
 *
 * Rules they follow: one y-axis; thin marks (2px lines, columns ≤ 24px with a rounded data
 * end and a square baseline); a 2px surface gap between touching marks; a legend whenever
 * there are two or more series; values in text ink, never in the series colour; a hover /
 * keyboard read-out; and a data-table view so nothing depends on colour or on hovering.
 * The six series colours are a fixed order validated for colour-vision deficiency in both
 * themes; more than six series are not drawn (the table still lists them all).
 */
type Chart = DashboardSpec['charts'][number];

const SERIES_VARS = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)', 'var(--series-5)', 'var(--series-6)'];
const MAX_SERIES = 6;

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function niceTicks(min: number, max: number, target = 4): number[] {
  if (min === max) {
    if (min === 0) return [0, 1];
    const pad = Math.abs(min) * 0.5;
    min -= pad;
    max += pad;
  }
  const span = max - min;
  const raw = span / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 7.5 ? 10 : norm >= 3.5 ? 5 : norm >= 1.5 ? 2 : 1) * mag;
  const start = Math.floor(min / step) * step;
  const end = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= end + step / 2; v += step) ticks.push(Math.round(v / step) * step);
  return ticks;
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => setWidth(Math.round(entries[0].contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

function prepare(chart: Chart) {
  const rows = Array.isArray(chart.data) ? chart.data.filter((r) => r && typeof r === 'object') : [];
  const allSeries = Array.isArray(chart.series) ? chart.series.filter((s) => s && typeof s.key === 'string') : [];
  const series = allSeries.slice(0, MAX_SERIES);
  const xKey = chart.xKey ?? 'x';
  const labels = rows.map((r) => fmtAny(r[xKey]));
  return { rows, series, allSeries, xKey, labels, dropped: allSeries.length - series.length };
}

function Legend({ series, kind }: { series: { key: string; label: string }[]; kind: 'line' | 'rect' }) {
  if (series.length < 2) return null;
  return (
    <ul className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-2" aria-label="Legend">
      {series.map((s, i) => (
        <li key={s.key} className="inline-flex items-center gap-1.5">
          <span aria-hidden className={kind === 'line' ? 'h-0.5 w-3.5 rounded-full' : 'size-2.5 rounded-[3px]'} style={{ background: SERIES_VARS[i] }} />
          {s.label || humanize(s.key)}
        </li>
      ))}
    </ul>
  );
}

function DataTable({ chart }: { chart: Chart }) {
  const { rows, allSeries, xKey } = prepare(chart);
  return (
    <div className="max-h-72 overflow-auto rounded-lg border border-line">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">{chart.title} — data</caption>
        <thead className="sticky top-0 bg-surface-2 text-xs text-ink-3">
          <tr>
            <th scope="col" className="px-3 py-2 font-semibold">
              {humanize(xKey)}
            </th>
            {allSeries.map((s) => (
              <th key={s.key} scope="col" className="px-3 py-2 text-right font-semibold">
                {s.label || humanize(s.key)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((r, i) => (
            <tr key={i}>
              <th scope="row" className="px-3 py-1.5 font-medium text-ink">
                {fmtAny(r[xKey])}
              </th>
              {allSeries.map((s) => (
                <td key={s.key} className="num px-3 py-1.5 text-right text-ink-2">
                  {fmtNumber(r[s.key])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface TipRow {
  label: string;
  value: string;
  color: string;
}

function Tooltip({ title, rows, x, width }: { title: string; rows: TipRow[]; x: number; width: number }) {
  const flip = x > width * 0.6;
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute top-1 z-10 min-w-32 rounded-lg border border-line bg-surface px-2.5 py-2 text-xs shadow-pop"
      style={flip ? { right: Math.max(4, width - x + 10) } : { left: x + 10 }}
    >
      <p className="mb-1 font-semibold text-ink">{title}</p>
      <ul className="space-y-0.5">
        {rows.map((r, i) => (
          <li key={i} className="flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-1.5 text-ink-2">
              <span className="h-0.5 w-3 rounded-full" style={{ background: r.color }} />
              {r.label}
            </span>
            <span className="num font-semibold text-ink">{r.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const M = { l: 44, r: 14, t: 10, b: 26 };
const H = 240;

function CartesianChart({ chart, type }: { chart: Chart; type: 'line' | 'bar' }) {
  const { rows, series, labels } = useMemo(() => prepare(chart), [chart]);
  const [ref, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const descId = useId();

  const values = rows.flatMap((r) => series.map((s) => num(r[s.key])).filter((v): v is number => v !== null));
  const dataMin = values.length ? Math.min(...values) : 0;
  const dataMax = values.length ? Math.max(...values) : 1;
  // Bars always grow from zero; lines include zero unless that would flatten the trend.
  const lo = type === 'bar' ? Math.min(0, dataMin) : dataMin >= 0 && dataMin < dataMax * 0.5 ? 0 : dataMin;
  const ticks = niceTicks(lo, Math.max(dataMax, lo + 1e-9));
  const yMin = ticks[0];
  const yMax = ticks[ticks.length - 1];
  const compact = Math.max(Math.abs(yMin), Math.abs(yMax)) >= 10000;
  const tickLabel = (v: number) => (compact ? fmtCompact(v) : fmtNumber(v));

  const W = Math.max(width, 240);
  const plotW = W - M.l - M.r;
  const plotH = H - M.t - M.b;
  const n = rows.length;
  const band = n > 0 ? plotW / n : plotW;
  const xAt = (i: number) => (type === 'bar' || n === 1 ? M.l + band * (i + 0.5) : M.l + (plotW * i) / (n - 1));
  const yAt = (v: number) => M.t + plotH - ((v - yMin) / (yMax - yMin || 1)) * plotH;
  const zeroY = yAt(Math.max(yMin, Math.min(0, yMax)));

  // Thin the x labels so they never collide (roughly one label per 64px).
  const every = Math.max(1, Math.ceil((n * 64) / Math.max(plotW, 1)));

  const onMove = (e: PointerEvent<SVGRectElement>) => {
    if (n === 0) return;
    const box = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - box.left;
    const i = type === 'bar' || n === 1 ? Math.floor(px / band) : Math.round((px / plotW) * (n - 1));
    setActive(Math.max(0, Math.min(n - 1, i)));
  };
  const onKey = (e: KeyboardEvent) => {
    if (n === 0) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      setActive((cur) => {
        if (e.key === 'Home') return 0;
        if (e.key === 'End') return n - 1;
        const base = cur ?? (e.key === 'ArrowRight' ? -1 : n);
        return Math.max(0, Math.min(n - 1, base + (e.key === 'ArrowRight' ? 1 : -1)));
      });
    } else if (e.key === 'Escape') setActive(null);
  };

  const tipRows: TipRow[] = active === null ? [] : series.map((s, i) => ({ label: s.label || humanize(s.key), value: fmtNumber(rows[active][s.key]), color: SERIES_VARS[i] }));
  const barW = Math.min(24, Math.max(3, (band * 0.72 - (series.length - 1) * 2) / Math.max(series.length, 1)));
  const groupW = series.length * barW + (series.length - 1) * 2;

  return (
    <div>
      <Legend series={series} kind={type === 'line' ? 'line' : 'rect'} />
      <div
        ref={ref}
        className="relative rounded-lg focus-visible:outline-2"
        tabIndex={0}
        role="group"
        aria-label={`${chart.title}. ${type === 'line' ? 'Line' : 'Bar'} chart with ${n} point${n === 1 ? '' : 's'}. Use the left and right arrow keys to read values.`}
        aria-describedby={descId}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
      >
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${chart.title} chart`} className="block max-w-full">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={M.l} x2={W - M.r} y1={yAt(t)} y2={yAt(t)} stroke="var(--line)" strokeWidth={1} />
              <text x={M.l - 8} y={yAt(t)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--ink-3)" className="num">
                {tickLabel(t)}
              </text>
            </g>
          ))}
          {labels.map((l, i) =>
            i % every === 0 ? (
              <text key={i} x={xAt(i)} y={H - 8} textAnchor="middle" fontSize={11} fill="var(--ink-3)" className="num">
                {l.length > 12 ? `${l.slice(0, 11)}…` : l}
              </text>
            ) : null,
          )}

          {active !== null && type === 'bar' ? <rect x={M.l + band * active} y={M.t} width={band} height={plotH} fill="var(--sunken)" opacity={0.7} /> : null}

          {type === 'bar'
            ? rows.map((r, i) =>
                series.map((s, si) => {
                  const v = num(r[s.key]);
                  if (v === null) return null;
                  const x = xAt(i) - groupW / 2 + si * (barW + 2);
                  const y = yAt(v);
                  const h = Math.abs(zeroY - y);
                  const top = Math.min(y, zeroY);
                  const rr = Math.min(4, barW / 2, h);
                  // Rounded at the data end, square at the baseline.
                  const d =
                    v >= 0
                      ? `M${x},${top + h} V${top + rr} Q${x},${top} ${x + rr},${top} H${x + barW - rr} Q${x + barW},${top} ${x + barW},${top + rr} V${top + h} Z`
                      : `M${x},${top} V${top + h - rr} Q${x},${top + h} ${x + rr},${top + h} H${x + barW - rr} Q${x + barW},${top + h} ${x + barW},${top + h - rr} V${top} Z`;
                  return <path key={`${i}-${s.key}`} d={d} fill={SERIES_VARS[si]} opacity={active === null || active === i ? 1 : 0.55} />;
                }),
              )
            : series.map((s, si) => {
                const pts = rows.map((r, i) => ({ i, v: num(r[s.key]) })).filter((p): p is { i: number; v: number } => p.v !== null);
                if (pts.length === 0) return null;
                const d = pts.map((p, k) => `${k === 0 ? 'M' : 'L'}${xAt(p.i).toFixed(1)},${yAt(p.v).toFixed(1)}`).join(' ');
                const last = pts[pts.length - 1];
                return (
                  <g key={s.key}>
                    {series.length === 1 && pts.length > 1 ? (
                      <path d={`${d} L${xAt(last.i).toFixed(1)},${zeroY} L${xAt(pts[0].i).toFixed(1)},${zeroY} Z`} fill={SERIES_VARS[si]} opacity={0.1} />
                    ) : null}
                    <path d={d} fill="none" stroke={SERIES_VARS[si]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                    {(pts.length === 1 ? pts : [last]).map((p) => (
                      <circle key={p.i} cx={xAt(p.i)} cy={yAt(p.v)} r={4} fill={SERIES_VARS[si]} stroke="var(--surface)" strokeWidth={2} />
                    ))}
                  </g>
                );
              })}

          <line x1={M.l} x2={W - M.r} y1={zeroY} y2={zeroY} stroke="var(--line-strong)" strokeWidth={1} />

          {active !== null && type === 'line' ? (
            <g>
              <line x1={xAt(active)} x2={xAt(active)} y1={M.t} y2={M.t + plotH} stroke="var(--ink-3)" strokeWidth={1} />
              {series.map((s, si) => {
                const v = num(rows[active][s.key]);
                return v === null ? null : <circle key={s.key} cx={xAt(active)} cy={yAt(v)} r={4.5} fill={SERIES_VARS[si]} stroke="var(--surface)" strokeWidth={2} />;
              })}
            </g>
          ) : null}

          <rect x={M.l} y={M.t} width={plotW} height={plotH} fill="transparent" onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setActive(null)} />
        </svg>
        {active !== null ? <Tooltip title={labels[active]} rows={tipRows} x={xAt(active)} width={W} /> : null}
        <p id={descId} className="sr-only" aria-live="polite">
          {active !== null ? `${labels[active]}: ${tipRows.map((r) => `${r.label} ${r.value}`).join(', ')}` : ''}
        </p>
      </div>
    </div>
  );
}

function PieChart({ chart }: { chart: Chart }) {
  const { rows, series, xKey } = useMemo(() => prepare(chart), [chart]);
  const [hover, setHover] = useState<number | null>(null);
  const valueKey = series[0]?.key;
  const raw = rows.map((r) => ({ label: fmtAny(r[xKey]), value: Math.max(0, num(valueKey ? r[valueKey] : null) ?? 0) })).filter((s) => s.value > 0);
  raw.sort((a, b) => b.value - a.value);
  // A pie reads up to six parts; smaller ones fold into "Other" (the table lists them all).
  const slices = raw.length > MAX_SERIES ? [...raw.slice(0, MAX_SERIES - 1), { label: 'Other', value: raw.slice(MAX_SERIES - 1).reduce((s, x) => s + x.value, 0) }] : raw;
  const total = slices.reduce((s, x) => s + x.value, 0);
  if (total <= 0) return <p className="py-6 text-center text-sm text-ink-3">No values to chart yet.</p>;

  const R = 84;
  const r = 50;
  const C = 96;
  let angle = -Math.PI / 2;
  const arcs = slices.map((s, i) => {
    const frac = s.value / total;
    const a0 = angle;
    const a1 = angle + frac * Math.PI * 2;
    angle = a1;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const p = (rad: number, a: number) => `${(C + rad * Math.cos(a)).toFixed(2)},${(C + rad * Math.sin(a)).toFixed(2)}`;
    const d =
      frac >= 0.9999
        ? `M${C},${C - R} A${R},${R} 0 1 1 ${C - 0.01},${C - R} Z M${C},${C - r} A${r},${r} 0 1 0 ${C + 0.01},${C - r} Z`
        : `M${p(R, a0)} A${R},${R} 0 ${large} 1 ${p(R, a1)} L${p(r, a1)} A${r},${r} 0 ${large} 0 ${p(r, a0)} Z`;
    return { ...s, d, frac, color: SERIES_VARS[i] };
  });
  const shown = hover !== null ? arcs[hover] : null;

  return (
    <div className="flex flex-col items-center gap-5 sm:flex-row sm:items-center">
      <svg width={192} height={192} viewBox="0 0 192 192" role="img" aria-label={`${chart.title}: ${arcs.map((a) => `${a.label} ${Math.round(a.frac * 100)}%`).join(', ')}`} className="shrink-0">
        {arcs.map((a, i) => (
          <path
            key={i}
            d={a.d}
            fill={a.color}
            fillRule="evenodd"
            stroke="var(--surface)"
            strokeWidth={2}
            opacity={hover === null || hover === i ? 1 : 0.55}
            onPointerEnter={() => setHover(i)}
            onPointerLeave={() => setHover(null)}
          />
        ))}
        <text x={C} y={C - 4} textAnchor="middle" fontSize={18} fontWeight={600} fill="var(--ink)">
          {shown ? `${Math.round(shown.frac * 100)}%` : fmtCompact(total)}
        </text>
        <text x={C} y={C + 14} textAnchor="middle" fontSize={11} fill="var(--ink-3)">
          {shown ? (shown.label.length > 14 ? `${shown.label.slice(0, 13)}…` : shown.label) : 'Total'}
        </text>
      </svg>
      <ul className="w-full min-w-0 flex-1 space-y-1.5 text-sm">
        {arcs.map((a, i) => (
          <li
            key={i}
            className={cx('flex items-center justify-between gap-3 rounded-md px-1.5 py-0.5', hover === i ? 'bg-sunken' : '')}
            onPointerEnter={() => setHover(i)}
            onPointerLeave={() => setHover(null)}
          >
            <span className="inline-flex min-w-0 items-center gap-2 text-ink-2">
              <span aria-hidden className="size-2.5 shrink-0 rounded-[3px]" style={{ background: a.color }} />
              <span className="truncate">{a.label}</span>
            </span>
            <span className="num shrink-0 text-ink">
              <span className="font-semibold">{fmtNumber(a.value)}</span> <span className="text-ink-3">· {Math.round(a.frac * 100)}%</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One chart from a department dashboard, with its legend, notes and a data-table view. */
export function ChartCard({ chart }: { chart: Chart }) {
  const [table, setTable] = useState(false);
  const { rows, series, dropped } = prepare(chart);
  const empty = rows.length === 0 || series.length === 0;
  const type = chart.type === 'bar' || chart.type === 'pie' ? chart.type : 'line';
  return (
    <section className="card viz-root flex flex-col p-5" aria-label={chart.title} data-testid="chart" data-chart-type={type}>
      <div className="mb-3 flex items-start justify-between gap-3">
        <h3 className="font-semibold text-ink">{chart.title}</h3>
        {empty ? null : (
          <button
            type="button"
            onClick={() => setTable((v) => !v)}
            aria-pressed={table}
            className="no-print inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-semibold text-ink-2 hover:bg-sunken hover:text-ink"
          >
            <Table2 aria-hidden className="size-3.5" />
            {table ? 'Show chart' : 'Show data'}
          </button>
        )}
      </div>
      {empty ? (
        <p className="py-8 text-center text-sm text-ink-3">No data recorded for this chart yet.</p>
      ) : table ? (
        <DataTable chart={chart} />
      ) : type === 'pie' ? (
        <PieChart chart={chart} />
      ) : (
        <CartesianChart chart={chart} type={type} />
      )}
      {dropped > 0 && !table ? <p className="mt-2 text-xs text-ink-3">Showing the first {MAX_SERIES} series; {dropped} more are listed under “Show data”.</p> : null}
      {chart.note ? <p className="mt-3 border-t border-line pt-2.5 text-xs text-ink-3">{chart.note}</p> : null}
    </section>
  );
}
