export interface DocsActivityPoint {
  key: string;
  label: string;
  title: string;
  published: number;
  updated: number;
  words: number;
  cumulative: number;
  cumulativeWords: number;
}

export interface DocsSeries {
  months12: DocsActivityPoint[];
  months24: DocsActivityPoint[];
  years: DocsActivityPoint[];
}

export interface DocsTopicStat {
  id: string;
  title: string;
  count: number;
  words: number;
}

export interface DocsTagStat {
  name: string;
  count: number;
  words: number;
}

export interface DocsEntry {
  href: string;
  title: string;
  date: string;
  section: string;
  sectionId: string;
  words: number;
  minutes: number;
  tags: string[];
}

export interface DocsExplorerData {
  series: DocsSeries;
  topics: DocsTopicStat[];
  tags: DocsTagStat[];
  entries: DocsEntry[];
}
