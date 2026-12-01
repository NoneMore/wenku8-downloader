import type { SugoiYear, ToplistSort } from '../site/client.js';

export const TOPLISTS: Array<{ name: string; value: ToplistSort; aliases: string[] }> = [
  { name: '今日热榜', value: 'dayvisit', aliases: ['day', 'today', 'dayvisit'] },
  { name: '本月热点', value: 'monthvisit', aliases: ['month', 'monthvisit'] },
  { name: '热门轻小说', value: 'allvisit', aliases: ['all', 'hot', 'allvisit'] },
  { name: '最受关注', value: 'goodnum', aliases: ['good', 'follow', 'goodnum'] },
  { name: '新书一览', value: 'postdate', aliases: ['new', 'postdate'] },
];

export const SUGOI_YEARS = Array.from(
  { length: 22 },
  (_value, index) => (2026 - index) as SugoiYear,
);

export function parseToplistSort(value: string): ToplistSort {
  const normalized = value.trim().toLowerCase();
  const toplist = TOPLISTS.find(
    (candidate) => candidate.value === normalized || candidate.aliases.includes(normalized),
  );
  if (!toplist) {
    throw new Error(`未知榜单：${value}。可用：day/month/all/good/new`);
  }
  return toplist.value;
}

export function isToplistSort(value: string): value is ToplistSort {
  return TOPLISTS.some((toplist) => toplist.value === value);
}

export function parseSugoiYear(value: string): SugoiYear {
  const year = Number(value);
  if (!Number.isInteger(year) || !SUGOI_YEARS.includes(year as SugoiYear)) {
    throw new Error(`年份必须在 2026 到 2005 之间：${value}`);
  }
  return year as SugoiYear;
}

export function parsePositiveInteger(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`必须是正整数：${value}`);
  return number;
}

export function parseBookReference(value: string): number {
  const normalized = value.trim();
  if (/^\d+$/.test(normalized)) return Number(normalized);

  const match = /wenku8\.net\/book\/(\d+)\.htm(?:[?#].*)?$/i.exec(normalized);
  if (!match?.[1]) throw new Error(`无法识别小说 ID 或 URL：${value}`);
  return Number(match[1]);
}
