import React from 'react';
import { AnalyticsResponse } from '../types.ts';

interface MonthlyCashflowChartProps {
  monthlyTrends?: AnalyticsResponse['monthlyTrends'];
  currency: string;
  isLoading?: boolean;
}

const MonthlyCashflowChart: React.FC<MonthlyCashflowChartProps> = ({
  monthlyTrends,
  currency,
  isLoading = false,
}) => {
  return (
    <div className="relative h-[240px] flex flex-col justify-end pt-4 min-w-0">
      {/* Muted Horizontal Gridlines */}
      <div className="absolute inset-x-0 top-4 bottom-7 flex flex-col justify-between pointer-events-none">
        <div className="border-b border-dashed hairline-border w-full" />
        <div className="border-b border-dashed hairline-border w-full" />
        <div className="border-b border-dashed hairline-border w-full" />
        <div className="border-b hairline-border w-full" />
      </div>

      {isLoading && (!monthlyTrends || monthlyTrends.length === 0) ? (
        <div className="relative z-10 flex items-end justify-between gap-2 sm:gap-4 h-[196px] px-2">
          {[42, 68, 55, 84, 61, 74].map((h, i) => (
            <div key={i} className="flex-1 flex flex-col items-center gap-2">
              <div
                className="w-5 sm:w-8 rounded-t bg-[var(--bg-raised)] animate-pulse"
                style={{ height: `${Math.round((h / 100) * 160)}px` }}
              />
              <div className="w-8 h-2.5 rounded bg-[var(--bg-raised)] animate-pulse" />
            </div>
          ))}
        </div>
      ) : monthlyTrends && monthlyTrends.length > 0 ? (
        <div className="relative z-10 flex items-end justify-between gap-1.5 sm:gap-4 h-[196px] px-1 sm:px-2 min-w-0">
          {monthlyTrends.map((m, idx) => {
            const isCurrent = idx === monthlyTrends.length - 1;
            const maxVal = Math.max(
              ...monthlyTrends.map((t) => Math.max(t.income, t.expense)),
              1000
            );
            const incHeight = Math.max(4, Math.round((m.income / maxVal) * 168));
            const expHeight = Math.max(4, Math.round((m.expense / maxVal) * 168));

            return (
              <div key={idx} className="flex-1 min-w-0 flex flex-col items-center gap-2">
                <div className="w-full flex items-end justify-center gap-1 sm:gap-1.5 h-[172px]">
                  <div
                    className="w-2.5 sm:w-4 rounded-t-[3px] bg-[var(--bg-raised)] border border-[var(--border-strong)] transition-opacity hover:opacity-80"
                    style={{ height: `${incHeight}px` }}
                    title={`${m.label} income: ${currency}${Math.round(m.income).toLocaleString()}`}
                  />
                  <div
                    className={`w-2.5 sm:w-4 rounded-t-[3px] transition-opacity hover:opacity-90 ${
                      isCurrent ? 'bg-[var(--accent)]' : 'bg-[var(--text-muted)] opacity-45'
                    }`}
                    style={{ height: `${expHeight}px` }}
                    title={`${m.label} expense: ${currency}${Math.round(m.expense).toLocaleString()}`}
                  />
                </div>
                <span
                  className={`text-[11px] sm:text-[12px] font-mono tabular-nums truncate max-w-full ${
                    isCurrent ? 'text-ink-primary font-medium' : 'text-ink-muted'
                  }`}
                >
                  {m.label}
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="h-full flex items-center justify-center text-[13px] text-ink-muted">
          No monthly cashflow history recorded yet
        </div>
      )}
    </div>
  );
};

export default MonthlyCashflowChart;
