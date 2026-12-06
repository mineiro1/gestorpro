import React, { useMemo, useState } from 'react';
import { Activity, CheckCircle, AlertTriangle, Droplets } from 'lucide-react';

export interface WaterHistoryPoint {
  visitId: string;
  dateIso: string;
  shortDate: string;
  fullDate: string;
  technicianName: string;
  phValue: number | null;
  phRaw: string | null;
  phStatus: 'ideal' | 'attention' | 'neutral' | null;
  chlorineValue: number | null;
  chlorineRaw: string | null;
  chlorineStatus: 'ideal' | 'attention' | 'neutral' | null;
}

interface WaterEvolutionChartProps {
  points: WaterHistoryPoint[];
  chlorineFree?: boolean;
}

type MetricView = 'both' | 'ph' | 'chlorine';

const PH_MIN = 6.6;
const PH_MAX = 8.2;
const PH_IDEAL_MIN = 7.2;
const PH_IDEAL_MAX = 7.6;

const CL_MIN = 0;
const CL_MAX = 5.0;
const CL_IDEAL_MIN = 1.0;
const CL_IDEAL_MAX = 3.0;

function clamp(val: number, min: number, max: number) {
  return Math.max(min, Math.min(max, val));
}

function buildSvgPath(coords: { x: number; y: number }[]): string {
  if (coords.length === 0) return '';
  if (coords.length === 1) return `M ${coords[0].x} ${coords[0].y}`;
  return coords.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
}

interface SingleMetricChartProps {
  title: string;
  unit: string;
  idealRangeLabel: string;
  colorStroke: string;
  colorDotFill: string;
  minVal: number;
  maxVal: number;
  idealMin: number;
  idealMax: number;
  series: {
    visitId: string;
    shortDate: string;
    fullDate: string;
    technicianName: string;
    value: number;
    raw: string;
    isIdeal: boolean;
  }[];
  yTicks: number[];
}

const SingleMetricChart: React.FC<SingleMetricChartProps> = ({
  title,
  unit,
  idealRangeLabel,
  colorStroke,
  colorDotFill,
  minVal,
  maxVal,
  idealMin,
  idealMax,
  series,
  yTicks,
}) => {
  const [selectedIdx, setSelectedIdx] = useState<number>(Math.max(0, series.length - 1));
  const safeSelectedIdx = Math.min(selectedIdx, Math.max(0, series.length - 1));
  const activePoint = series[safeSelectedIdx];

  const width = 480;
  const height = 176;
  const padLeft = 38;
  const padRight = 18;
  const padTop = 14;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const yForValue = (val: number) => {
    const clamped = clamp(val, minVal, maxVal);
    const ratio = (clamped - minVal) / (maxVal - minVal);
    return padTop + plotH - ratio * plotH;
  };

  const xForIndex = (idx: number) => {
    if (series.length <= 1) return padLeft + plotW / 2;
    return padLeft + (idx / (series.length - 1)) * plotW;
  };

  const idealTopY = yForValue(idealMax);
  const idealBottomY = yForValue(idealMin);
  const idealBandHeight = Math.max(2, idealBottomY - idealTopY);

  const coords = series.map((pt, idx) => ({
    x: xForIndex(idx),
    y: yForValue(pt.value),
  }));

  const linePath = buildSvgPath(coords);
  const idealCount = series.filter((s) => s.isIdeal).length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">{title}</h3>
          <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
            Faixa ideal: {idealRangeLabel} · {idealCount} de {series.length} na faixa ideal
          </p>
        </div>
        {activePoint && (
          <div className="text-right">
            <span className="text-base font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums">
              {activePoint.value.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 2 })}
              {unit ? ` ${unit}` : ''}
            </span>
            <span className="mx-1.5 text-[#C4B8DC] dark:text-[#4D3D70]" aria-hidden="true">·</span>
            <span
              className={`text-xs font-bold ${
                activePoint.isIdeal
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
            >
              {activePoint.isIdeal ? 'Ideal' : 'Em ajuste'}
            </span>
            <p className="text-[11px] text-[#6B6782] dark:text-[#A89EC0] tabular-nums">
              {activePoint.fullDate} · {activePoint.technicianName}
            </p>
          </div>
        )}
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-auto min-w-[300px] select-none"
          role="img"
          aria-label={`Gráfico de evolução de ${title} nas últimas ${series.length} visitas`}
        >
          {/* Ideal range shaded band */}
          <rect
            x={padLeft}
            y={idealTopY}
            width={plotW}
            height={idealBandHeight}
            rx={4}
            className="fill-emerald-500/12 dark:fill-emerald-400/15"
          />

          {/* Horizontal reference ticks */}
          {yTicks.map((tick) => {
            const y = yForValue(tick);
            return (
              <g key={tick}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  className="stroke-[#E6E2F0] dark:stroke-[#2E2348]"
                  strokeDasharray="3 3"
                  strokeWidth={1}
                />
                <text
                  x={padLeft - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  className="fill-[#6B6782] dark:fill-[#A89EC0] text-[10px] font-medium tabular-nums"
                >
                  {tick.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                </text>
              </g>
            );
          })}

          {/* Ideal zone subtle label */}
          <text
            x={width - padRight - 4}
            y={idealTopY + 11}
            textAnchor="end"
            className="fill-emerald-700/80 dark:fill-emerald-300/80 text-[9px] font-semibold"
          >
            Faixa ideal
          </text>

          {/* Line path */}
          {series.length > 1 && (
            <path
              d={linePath}
              fill="none"
              stroke={colorStroke}
              strokeWidth={2.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {/* Data points */}
          {series.map((pt, idx) => {
            const { x, y } = coords[idx];
            const isActive = idx === safeSelectedIdx;
            return (
              <g
                key={pt.visitId}
                className="cursor-pointer"
                onClick={() => setSelectedIdx(idx)}
                onMouseEnter={() => setSelectedIdx(idx)}
              >
                {isActive && (
                  <circle
                    cx={x}
                    cy={y}
                    r={10}
                    fill={pt.isIdeal ? colorDotFill : '#D97706'}
                    opacity={0.18}
                  />
                )}
                <circle
                  cx={x}
                  cy={y}
                  r={isActive ? 5.5 : 4}
                  fill={pt.isIdeal ? colorDotFill : '#D97706'}
                  className="stroke-white dark:stroke-[#171126]"
                  strokeWidth={2}
                />
                <text
                  x={x}
                  y={height - 8}
                  textAnchor="middle"
                  className={`text-[10px] tabular-nums ${
                    isActive
                      ? 'fill-[#1E1B2E] dark:fill-[#F4F1FA] font-bold'
                      : 'fill-[#6B6782] dark:fill-[#A89EC0] font-medium'
                  }`}
                >
                  {pt.shortDate}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
};

export default function WaterEvolutionChart({ points, chlorineFree = false }: WaterEvolutionChartProps) {
  const [view, setView] = useState<MetricView>('both');

  const phSeries = useMemo(
    () =>
      points
        .filter((p) => p.phValue !== null)
        .map((p) => ({
          visitId: p.visitId,
          shortDate: p.shortDate,
          fullDate: p.fullDate,
          technicianName: p.technicianName,
          value: p.phValue as number,
          raw: p.phRaw || String(p.phValue),
          isIdeal: (p.phValue as number) >= PH_IDEAL_MIN && (p.phValue as number) <= PH_IDEAL_MAX,
        })),
    [points]
  );

  const chlorineSeries = useMemo(
    () =>
      points
        .filter((p) => p.chlorineValue !== null)
        .map((p) => ({
          visitId: p.visitId,
          shortDate: p.shortDate,
          fullDate: p.fullDate,
          technicianName: p.technicianName,
          value: p.chlorineValue as number,
          raw: p.chlorineRaw || String(p.chlorineValue),
          isIdeal: chlorineFree
            ? (p.chlorineValue as number) <= 0.1
            : (p.chlorineValue as number) >= CL_IDEAL_MIN && (p.chlorineValue as number) <= CL_IDEAL_MAX,
        })),
    [points, chlorineFree]
  );

  const qualitativePoints = useMemo(
    () => points.filter((p) => p.phRaw !== null || p.chlorineRaw !== null),
    [points]
  );

  const hasNumericPh = phSeries.length > 0;
  const hasNumericChlorine = chlorineSeries.length > 0;
  const hasNumericCharts = hasNumericPh || hasNumericChlorine;

  if (qualitativePoints.length === 0) {
    return null;
  }

  const totalIdealChecks =
    phSeries.filter((s) => s.isIdeal).length + chlorineSeries.filter((s) => s.isIdeal).length;
  const totalNumericChecks = phSeries.length + chlorineSeries.length;
  const stabilityPct =
    totalNumericChecks > 0 ? Math.round((totalIdealChecks / totalNumericChecks) * 100) : null;

  const showBothColumns = view === 'both' && hasNumericPh && hasNumericChlorine;

  return (
    <section className="rs-card overflow-hidden">
      <div className="p-5 sm:p-6 border-b border-[#EFEBF7] dark:border-[#2E2348] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Activity size={18} className="text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
            <h2 className="text-base sm:text-lg font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA]">
              Evolução da Qualidade da Água
            </h2>
          </div>
          <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] mt-0.5 tabular-nums">
            Últimas {qualitativePoints.length}{' '}
            {qualitativePoints.length === 1 ? 'medição registrada' : 'medições registradas'}
            {stabilityPct !== null && (
              <>
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                  {stabilityPct}% de estabilidade na faixa ideal
                </span>
              </>
            )}
          </p>
        </div>

        {hasNumericPh && hasNumericChlorine && (
          <div className="inline-flex items-center p-1 rounded-xl bg-[#F5F4F9] dark:bg-[#1E1631] border border-[#E6E2F0] dark:border-[#2E2348] self-start sm:self-auto">
            <button
              type="button"
              onClick={() => setView('both')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                view === 'both'
                  ? 'bg-white dark:bg-[#2E1E52] text-[#6B21A8] dark:text-[#F4F1FA] shadow-xs'
                  : 'text-[#6B6782] dark:text-[#A89EC0] hover:text-[#1E1B2E] dark:hover:text-[#F4F1FA]'
              }`}
            >
              pH e Cloro
            </button>
            <button
              type="button"
              onClick={() => setView('ph')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                view === 'ph'
                  ? 'bg-white dark:bg-[#2E1E52] text-[#6B21A8] dark:text-[#F4F1FA] shadow-xs'
                  : 'text-[#6B6782] dark:text-[#A89EC0] hover:text-[#1E1B2E] dark:hover:text-[#F4F1FA]'
              }`}
            >
              pH
            </button>
            <button
              type="button"
              onClick={() => setView('chlorine')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                view === 'chlorine'
                  ? 'bg-white dark:bg-[#2E1E52] text-[#6B21A8] dark:text-[#F4F1FA] shadow-xs'
                  : 'text-[#6B6782] dark:text-[#A89EC0] hover:text-[#1E1B2E] dark:hover:text-[#F4F1FA]'
              }`}
            >
              Cloro
            </button>
          </div>
        )}
      </div>

      <div className="p-5 sm:p-6">
        {hasNumericCharts ? (
          <div className={showBothColumns ? 'grid grid-cols-1 lg:grid-cols-2 gap-6 lg:gap-8' : 'space-y-6'}>
            {(view === 'both' || view === 'ph' || !hasNumericChlorine) && hasNumericPh && (
              <SingleMetricChart
                title="Estabilidade do pH"
                unit=""
                idealRangeLabel="7,2 a 7,6"
                colorStroke="#7C3AED"
                colorDotFill="#6B21A8"
                minVal={PH_MIN}
                maxVal={PH_MAX}
                idealMin={PH_IDEAL_MIN}
                idealMax={PH_IDEAL_MAX}
                series={phSeries}
                yTicks={[6.8, 7.2, 7.6, 8.0]}
              />
            )}

            {(view === 'both' || view === 'chlorine' || !hasNumericPh) && hasNumericChlorine && (
              <SingleMetricChart
                title={chlorineFree ? 'Controle Sem Cloro' : 'Estabilidade do Cloro Livre'}
                unit="ppm"
                idealRangeLabel={chlorineFree ? 'Sem cloro (0 ppm)' : '1,0 a 3,0 ppm'}
                colorStroke="#0891B2"
                colorDotFill="#0E7490"
                minVal={CL_MIN}
                maxVal={CL_MAX}
                idealMin={chlorineFree ? 0 : CL_IDEAL_MIN}
                idealMax={chlorineFree ? 0.25 : CL_IDEAL_MAX}
                series={chlorineSeries}
                yTicks={[0, 1.0, 3.0, 5.0]}
              />
            )}
          </div>
        ) : (
          /* Fallback limpo caso as visitas tenham registros qualitativos (ex.: "Ideal", "Normal") sem valor numérico */
          <div className="divide-y divide-[#EFEBF7] dark:divide-[#2E2348]">
            {qualitativePoints.map((pt) => (
              <div key={pt.visitId} className="py-3 first:pt-0 last:pb-0 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <Droplets size={16} className="text-[#6B21A8] dark:text-[#C084FC] shrink-0" />
                  <div>
                    <p className="text-sm font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tabular-nums">{pt.fullDate}</p>
                    <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">{pt.technicianName}</p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  {pt.phRaw && (
                    <span className="inline-flex items-center gap-1.5 font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                      <span className="text-[#6B6782] dark:text-[#A89EC0]">pH:</span>
                      <span>{pt.phRaw}</span>
                      {pt.phStatus === 'ideal' && <CheckCircle size={13} className="text-emerald-600 dark:text-emerald-400" />}
                      {pt.phStatus === 'attention' && <AlertTriangle size={13} className="text-amber-600 dark:text-amber-400" />}
                    </span>
                  )}
                  {pt.chlorineRaw && (
                    <span className="inline-flex items-center gap-1.5 font-semibold text-[#1E1B2E] dark:text-[#EDE8F7]">
                      <span className="text-[#6B6782] dark:text-[#A89EC0]">Cloro:</span>
                      <span>{pt.chlorineRaw}</span>
                      {pt.chlorineStatus === 'ideal' && <CheckCircle size={13} className="text-emerald-600 dark:text-emerald-400" />}
                      {pt.chlorineStatus === 'attention' && <AlertTriangle size={13} className="text-amber-600 dark:text-amber-400" />}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
