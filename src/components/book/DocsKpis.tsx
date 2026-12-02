import {KPI} from '@heroui-pro/react/kpi';
import {KPIGroup} from '@heroui-pro/react/kpi-group';
import {formatReading, formatWords} from '../../lib/docs-index.mjs';
import './docs-insights.css';

export interface DocsKpisProps {
  docCount: number;
  wordCount: number;
  sectionCount: number;
  newThisMonth: number;
  previousMonth: number;
  recent30: number;
  previous30: number;
}

function change(current: number, previous: number) {
  const delta = current - previous;
  const trend = delta > 0 ? 'up' as const : delta < 0 ? 'down' as const : 'neutral' as const;
  return {trend, text: `${delta > 0 ? `+${delta}` : delta}`};
}

function Stat({name, title, value, detail, trend, trendText}: {name: string; title: string; value: number; detail: string; trend?: 'up' | 'down' | 'neutral'; trendText?: string}) {
  return <KPI data-docs-kpi={name}>
    <KPI.Header>
      <KPI.Title>{title}</KPI.Title>
      {trend && trendText ? <KPI.Trend className="ml-auto" trend={trend}>{trendText}</KPI.Trend> : null}
    </KPI.Header>
    <KPI.Content>
      <KPI.Value maximumFractionDigits={0} value={value} />
    </KPI.Content>
    <KPI.Footer>{detail}</KPI.Footer>
  </KPI>;
}

/** Build-time corpus totals. Trends compare the current period with the previous one. */
export default function DocsKpis({docCount, wordCount, sectionCount, newThisMonth, previousMonth, recent30, previous30}: DocsKpisProps) {
  const month = change(newThisMonth, previousMonth);
  const window = change(recent30, previous30);
  const label = `共 ${docCount} 篇文档，${formatWords(wordCount)}，${sectionCount} 个专题，近 30 天 ${recent30} 篇`;
  return <KPIGroup className="docs-index__kpis" aria-label={label} data-docs-kpis data-book-island>
    <Stat name="docs" title="文档" value={docCount} detail={`共 ${docCount} 篇文档`} trend={month.trend} trendText={`${month.text} 较上月`} />
    <Stat name="words" title="字数" value={wordCount} detail={formatReading(wordCount)} />
    <Stat name="topics" title="专题" value={sectionCount} detail={`${sectionCount} 个专题`} />
    <Stat name="recent" title="近 30 天" value={recent30} detail="新发表" trend={window.trend} trendText={`${window.text} 较前 30 天`} />
  </KPIGroup>;
}
