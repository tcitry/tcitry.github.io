import {KPI} from '@heroui-pro/react/kpi';
import {KPIGroup} from '@heroui-pro/react/kpi-group';
import './docs-insights.css';

export interface DocsKpisProps {
  docCount: number;
  sectionCount: number;
  newThisMonth: number;
}

function Stat({name, title, value, detail}: {name: string; title: string; value: number; detail: string}) {
  return <KPI variant="transparent" data-docs-kpi={name}>
    <KPI.Header>
      <KPI.Title>{title}</KPI.Title>
    </KPI.Header>
    <KPI.Content>
      <KPI.Value maximumFractionDigits={0} value={value} />
    </KPI.Content>
    <KPI.Footer>{detail}</KPI.Footer>
  </KPI>;
}

/** Published docs, topics, and this month's new articles. Static markup; the chart hydrates separately. */
export default function DocsKpis({docCount, sectionCount, newThisMonth}: DocsKpisProps) {
  const label = `共 ${docCount} 篇文档，${sectionCount} 个专题，本月新增 ${newThisMonth} 篇`;
  return <KPIGroup className="docs-index__kpis" aria-label={label} data-docs-kpis>
    <Stat name="docs" title="文档" value={docCount} detail={`共 ${docCount} 篇文档`} />
    <KPIGroup.Separator />
    <Stat name="topics" title="专题" value={sectionCount} detail={`${sectionCount} 个专题`} />
    <KPIGroup.Separator />
    <Stat name="new" title="本月新增" value={newThisMonth} detail="本月发表" />
  </KPIGroup>;
}
