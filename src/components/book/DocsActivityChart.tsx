import {useId, type ComponentProps} from 'react';
import {AreaChart} from '@heroui-pro/react/area-chart';
import type {DocsActivityPoint} from './docs-activity';
import './docs-insights.css';

export type {DocsActivityPoint};

/** Client-only chart. The landing also renders an HTML table of the same counts. */
export default function DocsActivityChart({activity}: {activity: DocsActivityPoint[]}) {
  const id = useId().replace(/:/g, '');
  const publishedFill = `${id}-published`;
  const updatedFill = `${id}-updated`;
  const peak = Math.max(1, ...activity.map((point) => Math.max(point.published, point.updated)));
  const data = activity.map((point) => ({key: point.key, label: point.label, title: point.title, published: point.published, updated: point.updated}));

  return <div className="docs-index__chart" data-docs-activity-chart>
    <AreaChart aria-hidden="true" data={data} height={168} margin={{bottom: 0, left: 8, right: 12, top: 8}}>
      <defs>
        <linearGradient id={publishedFill} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="var(--docs-published)" stopOpacity={0.18} />
          <stop offset="100%" stopColor="var(--docs-published)" stopOpacity={0.02} />
        </linearGradient>
        <linearGradient id={updatedFill} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="var(--docs-updated)" stopOpacity={0.16} />
          <stop offset="100%" stopColor="var(--docs-updated)" stopOpacity={0.02} />
        </linearGradient>
      </defs>
      <AreaChart.Grid vertical={false} />
      <AreaChart.XAxis dataKey="label" interval="preserveStartEnd" tickMargin={8} />
      <AreaChart.YAxis allowDecimals={false} domain={[0, peak]} width={28} />
      <AreaChart.Area dataKey="published" dot={false} fill={`url(#${publishedFill})`} isAnimationActive={false} name="发表" stroke="var(--docs-published)" strokeWidth={1.5} type="monotone" />
      <AreaChart.Area dataKey="updated" dot={false} fill={`url(#${updatedFill})`} isAnimationActive={false} name="更新" stroke="var(--docs-updated)" strokeWidth={1.5} type="monotone" />
      <AreaChart.Tooltip content={(props) => {
        const payload = props.payload ?? [];
        const point = payload[0]?.payload as DocsActivityPoint | undefined;
        if (!props.active || !point || payload.length === 0) return null;
        const series: NonNullable<ComponentProps<typeof AreaChart.TooltipContent>['payload']> = payload.map((entry) => ({
          color: entry.color,
          dataKey: typeof entry.dataKey === 'string' || typeof entry.dataKey === 'number' ? entry.dataKey : undefined,
          name: typeof entry.name === 'string' ? entry.name : undefined,
          stroke: typeof entry.stroke === 'string' ? entry.stroke : undefined,
          value: typeof entry.value === 'number' || typeof entry.value === 'string' ? entry.value : undefined,
        }));
        return <AreaChart.TooltipContent active label={point.title} payload={series} />;
      }} />
    </AreaChart>
  </div>;
}
