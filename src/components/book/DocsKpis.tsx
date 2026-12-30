import {KPI} from '@heroui-pro/react/kpi';
import {KPIGroup} from '@heroui-pro/react/kpi-group';
import {TrendChip} from '@heroui-pro/react/trend-chip';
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
  return {trend, magnitude: Math.abs(delta)};
}

function Stat({name, title, value, detail, trend, magnitude, trendSuffix}: {
  name: string;
  title: string;
  value: number;
  detail?: string;
  trend?: 'up' | 'down' | 'neutral';
  magnitude?: number;
  trendSuffix?: string;
}) {
  return <KPI data-docs-kpi={name}>
    <KPI.Header>
      <KPI.Title>{title}</KPI.Title>
      {trend && trendSuffix != null && magnitude != null ? <KPI.Trend className="docs-index__kpi-trend" trend={trend} variant="soft">
        {magnitude}
        <TrendChip.Suffix>{trendSuffix}</TrendChip.Suffix>
      </KPI.Trend> : null}
    </KPI.Header>
    <KPI.Content>
      <KPI.Value maximumFractionDigits={0} value={value} />
    </KPI.Content>
    {detail ? <KPI.Footer>{detail}</KPI.Footer> : null}
  </KPI>;
}

/** Build-time corpus totals. Trends compare newly published counts across adjacent periods. */
export default function DocsKpis({docCount, wordCount, sectionCount, newThisMonth, previousMonth, recent30, previous30}: DocsKpisProps) {
  const month = change(newThisMonth, previousMonth);
  const window = change(recent30, previous30);
  const label = `共 ${docCount} 篇文档，${formatWords(wordCount)}，${sectionCount} 个专题，近 30 天 ${recent30} 篇`;
  return <KPIGroup className="docs-index__kpis" aria-label={label} data-docs-kpis data-book-island>
    <Stat name="docs" title="文档" value={docCount} detail={`本月新发 ${newThisMonth}`} trend={month.trend} magnitude={month.magnitude} trendSuffix="较上月" />
    <Stat name="words" title="字数" value={wordCount} detail={formatReading(wordCount)} />
    <Stat name="topics" title="专题" value={sectionCount} />
    <Stat name="recent" title="近 30 天" value={recent30} detail="新发表" trend={window.trend} magnitude={window.magnitude} trendSuffix="较前 30 天" />
  </KPIGroup>;
}
