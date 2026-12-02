import {useEffect, useId, useState, type ComponentProps} from 'react';
import {AreaChart} from '@heroui-pro/react/area-chart';
import {BarChart} from '@heroui-pro/react/bar-chart';
import {Segment} from '@heroui-pro/react/segment';
import type {DocsActivityPoint, DocsExplorerData} from './docs-activity';
import DocsRecent from './DocsRecent';
import './docs-insights.css';

type WindowKey = '12' | '24' | 'all';
type TrendKey = 'count' | 'words' | 'total';
type BreakdownKey = 'topic' | 'tag';
type AmountKey = 'count' | 'words';
type Filter = {type: 'all'} | {type: 'topic'; id: string} | {type: 'tag'; name: string};

const windows: {id: WindowKey; label: string}[] = [
  {id: '12', label: '近 12 个月'},
  {id: '24', label: '近 24 个月'},
  {id: 'all', label: '全部年份'},
];
const trends: {id: TrendKey; label: string}[] = [
  {id: 'count', label: '篇数'},
  {id: 'words', label: '字数'},
  {id: 'total', label: '累计'},
];

function pointsFor(data: DocsExplorerData, windowKey: WindowKey) {
  if (windowKey === '24') return data.series.months24;
  if (windowKey === 'all') return data.series.years;
  return data.series.months12;
}

function chartRows(points: DocsActivityPoint[]) {
  return points.map((point) => ({
    key: point.key,
    label: point.label,
    title: point.title,
    published: point.published,
    updated: point.updated,
    words: point.words,
    cumulative: point.cumulative,
  }));
}

export default function DocsExplorer({data}: {data: DocsExplorerData}) {
  const [windowKey, setWindowKey] = useState<WindowKey>('12');
  const [trendKey, setTrendKey] = useState<TrendKey>('count');
  const [breakdown, setBreakdown] = useState<BreakdownKey>('topic');
  const [amount, setAmount] = useState<AmountKey>('count');
  const [filter, setFilter] = useState<Filter>({type: 'all'});
  const [mounted, setMounted] = useState(false);
  const gradient = useId().replace(/:/g, '');
  useEffect(() => { setMounted(true); }, []);

  const points = chartRows(pointsFor(data, windowKey));
  const range = points.length ? `${points[0].title} – ${points[points.length - 1].title}` : '';
  const peak = Math.max(1, ...points.map((point) => trendKey === 'words' ? point.words : trendKey === 'total' ? point.cumulative : Math.max(point.published, point.updated)));
  const bars = (breakdown === 'topic' ? data.topics.map((item) => ({id: item.id, title: item.title, count: item.count, words: item.words})) : data.tags.map((item) => ({id: item.name, title: item.name, count: item.count, words: item.words})))
    .filter((item) => (amount === 'words' ? item.words : item.count) > 0)
    .sort((a, b) => (amount === 'words' ? b.words - a.words : b.count - a.count) || a.title.localeCompare(b.title, 'zh-CN'))
    .slice(0, 8)
    .map((item) => ({id: item.id, title: item.title, value: amount === 'words' ? item.words : item.count}));
  const entries = data.entries.filter((entry) => {
    if (filter.type === 'topic') return entry.sectionId === filter.id;
    if (filter.type === 'tag') return entry.tags.includes(filter.name);
    return true;
  }).slice(0, 12);
  const filterLabel = filter.type === 'topic' ? data.topics.find((topic) => topic.id === filter.id)?.title : filter.type === 'tag' ? filter.name : '';

  const selectId = (id: string) => {
    setFilter((current) => {
      if (breakdown === 'topic' && current.type === 'topic' && current.id === id) return {type: 'all'};
      if (breakdown === 'tag' && current.type === 'tag' && current.name === id) return {type: 'all'};
      return breakdown === 'topic' ? {type: 'topic', id} : {type: 'tag', name: id};
    });
  };
  const selectBar = (title: string) => {
    const row = bars.find((item) => item.title === title);
    if (row) selectId(row.id);
  };

  return <>
    <section className="docs-index__panel" aria-labelledby="docs-activity" data-docs-explorer data-book-island>
      <div className="docs-index__panel-head">
        <p className="docs-index__panel-title" id="docs-activity">发表与更新<span className="docs-index__chart-range">{range}</span></p>
        <div className="docs-index__controls">
          <Segment aria-label="时间范围" size="sm" selectedKey={windowKey} onSelectionChange={(key) => setWindowKey(String(key) as WindowKey)}>
            {windows.map((item) => <Segment.Item key={item.id} id={item.id}>{item.label}</Segment.Item>)}
          </Segment>
          <Segment aria-label="统计维度" size="sm" selectedKey={trendKey} onSelectionChange={(key) => setTrendKey(String(key) as TrendKey)}>
            {trends.map((item) => <Segment.Item key={item.id} id={item.id}>{item.label}</Segment.Item>)}
          </Segment>
        </div>
      </div>
      {mounted ? <TrendChart gradient={gradient} peak={peak} points={points} trendKey={trendKey} /> : <div className="docs-index__chart-fallback" aria-hidden="true" />}
    </section>
    <section className="docs-index__panel" aria-label="专题与标签分布" data-book-island>
      <div className="docs-index__panel-head">
        <p className="docs-index__panel-title">分布</p>
        <div className="docs-index__controls">
          <Segment aria-label="分布对象" size="sm" selectedKey={breakdown} onSelectionChange={(key) => { setBreakdown(String(key) as BreakdownKey); setFilter({type: 'all'}); }}>
            <Segment.Item id="topic">专题</Segment.Item>
            <Segment.Item id="tag">标签</Segment.Item>
          </Segment>
          <Segment aria-label="分布度量" size="sm" selectedKey={amount} onSelectionChange={(key) => setAmount(String(key) as AmountKey)}>
            <Segment.Item id="count">篇数</Segment.Item>
            <Segment.Item id="words">字数</Segment.Item>
          </Segment>
        </div>
      </div>
      <div className="docs-index__filters" role="group" aria-label={breakdown === 'topic' ? '按专题筛选' : '按标签筛选'}>
        <button type="button" className="docs-index__reset" aria-pressed={filter.type === 'all'} data-docs-filter="all" onClick={() => setFilter({type: 'all'})}>全部</button>
        {bars.map((item) => {
          const pressed = (filter.type === 'topic' && filter.id === item.id) || (filter.type === 'tag' && filter.name === item.id);
          return <button type="button" className="docs-index__filter" key={item.id} aria-pressed={pressed} data-docs-filter={item.id} onClick={() => selectId(item.id)}>{item.title}</button>;
        })}
      </div>
      {mounted && bars.length > 0 ? <TopicBars rows={bars} onSelect={selectBar} /> : <div className="docs-index__bars-fallback" aria-hidden="true" />}
      {filterLabel ? <p className="docs-index__filter-note" data-docs-filter-note>最近更新已按「{filterLabel}」筛选</p> : null}
    </section>
    <h2 id="recent">最近更新</h2>
    <DocsRecent empty={filter.type === 'all' ? '暂无已发布文档' : '这个筛选下暂无最近更新'} items={entries} />
  </>;
}

function TrendChart({points, trendKey, peak, gradient}: {points: ReturnType<typeof chartRows>; trendKey: TrendKey; peak: number; gradient: string}) {
  return <div className="docs-index__chart" data-docs-activity-chart>
    <AreaChart aria-label="发表与更新" data={points as Array<Record<string, string | number | null>>} height={240} margin={{bottom: 0, left: 8, right: 12, top: 8}}>
      <defs>
        <linearGradient id={`${gradient}-published`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="var(--docs-published)" stopOpacity={0.2} />
          <stop offset="100%" stopColor="var(--docs-published)" stopOpacity={0.02} />
        </linearGradient>
        <linearGradient id={`${gradient}-updated`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="var(--docs-updated)" stopOpacity={0.18} />
          <stop offset="100%" stopColor="var(--docs-updated)" stopOpacity={0.02} />
        </linearGradient>
      </defs>
      <AreaChart.Grid vertical={false} />
      <AreaChart.XAxis dataKey="label" interval="preserveStartEnd" tickMargin={8} />
      <AreaChart.YAxis allowDecimals={false} domain={[0, peak]} width={trendKey === 'words' ? 40 : 28} />
      {trendKey === 'count' ? <>
        <AreaChart.Area dataKey="published" dot={false} fill={`url(#${gradient}-published)`} isAnimationActive={false} name="发表" stroke="var(--docs-published)" strokeWidth={1.5} type="monotone" />
        <AreaChart.Area dataKey="updated" dot={false} fill={`url(#${gradient}-updated)`} isAnimationActive={false} name="更新" stroke="var(--docs-updated)" strokeWidth={1.5} type="monotone" />
      </> : <AreaChart.Area dataKey={trendKey === 'words' ? 'words' : 'cumulative'} dot={false} fill={`url(#${gradient}-updated)`} isAnimationActive={false} name={trendKey === 'words' ? '发表字数' : '累计篇数'} stroke="var(--docs-updated)" strokeWidth={1.5} type="monotone" />}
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

function TopicBars({rows, onSelect}: {rows: {id: string; title: string; value: number}[]; onSelect: (title: string) => void}) {
  return <div className="docs-index__bars" data-docs-bars>
    <BarChart data={rows as Array<Record<string, string | number>>} height={Math.max(180, rows.length * 32)} layout="vertical" margin={{bottom: 0, left: 4, right: 12, top: 4}}>
      <BarChart.Grid horizontal={false} />
      <BarChart.XAxis type="number" allowDecimals={false} />
      <BarChart.YAxis dataKey="title" type="category" width={92} />
      <BarChart.Bar dataKey="value" fill="var(--docs-updated)" isAnimationActive={false} name="数量" radius={4} onClick={(row) => onSelect(String((row as {title?: string}).title || ''))} />
      <BarChart.Tooltip content={<BarChart.TooltipContent />} />
    </BarChart>
  </div>;
}
