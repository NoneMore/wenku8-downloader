import { input, select } from '@inquirer/prompts';
import type { BookSummary } from '../domain/book.js';
import { parseBookReference } from '../domain/ids.js';
import { SUGOI_YEARS, TOPLISTS, isToplistSort, parseSugoiYear } from './args.js';
import { createClient, runDownload, type DownloadCliOptions } from './download.js';
import { checkEnvironment } from './epubcheck.js';
import { printBookInfo, printSearchResults } from './ui.js';

const BACK = '__back__';
const EXIT = '__exit__';

export async function interactive(): Promise<void> {
  while (true) {
    const action = await select({
      message: '请选择操作',
      loop: false,
      choices: [
        { name: '搜索下载', value: 'search-download' },
        ...TOPLISTS.map((toplist) => ({ name: toplist.name, value: toplist.value })),
        { name: '轻小说大赏', value: 'sugoi' },
        { name: '检查环境', value: 'doctor' },
        { name: '退出', value: EXIT },
      ],
    });
    if (action === EXIT) return;
    if (action === 'doctor') {
      await checkEnvironment();
      return;
    }
    if (action === 'search-download') {
      if (await interactiveSearchDownload()) return;
    } else if (isToplistSort(action)) {
      if (await downloadFromResults(await (await createClient()).toplist(action))) return;
    } else if (action === 'sugoi') {
      if (await interactiveSugoi()) return;
    }
  }
}

/** Prints search results and downloads the chosen book when `--download` was passed. */
export async function printResultsAndMaybeDownload(
  results: BookSummary[],
  options: DownloadCliOptions & { download?: boolean },
): Promise<void> {
  printSearchResults(results);
  if (!options.download || results.length === 0) return;
  const selected = await selectBookFromResults(results);
  if (selected !== BACK) await runDownload(selected, options);
}

/** Returns whether the interactive session should end. */
async function downloadFromResults(results: BookSummary[]): Promise<boolean> {
  printSearchResults(results);
  if (results.length === 0) return true;
  const selected = await selectBookFromResults(results);
  if (selected === BACK) return false;
  return previewAndMaybeDownload(selected);
}

async function interactiveSearchDownload(): Promise<boolean> {
  const type = await select({
    message: '搜索方式',
    loop: false,
    choices: [
      { name: '小说名（模糊搜索）', value: 'articlename' },
      { name: '作者名', value: 'author' },
      { name: '小说 ID', value: 'id' },
      { name: '返回上级', value: BACK },
    ],
  });
  if (type === BACK) return false;
  if (type === 'id') {
    const reference = await input({ message: '小说 ID 或详情页 URL（留空/q 返回上级）' });
    if (isBackInput(reference)) return false;
    return previewAndMaybeDownload(reference);
  }
  const keyword = await input({ message: '搜索关键词（留空/q 返回上级）' });
  if (isBackInput(keyword)) return false;
  return downloadFromResults(await (await createClient()).search(keyword, type));
}

async function interactiveSugoi(): Promise<boolean> {
  const year = await select({
    message: '选择年份',
    loop: false,
    choices: [
      ...SUGOI_YEARS.map((value) => ({ name: `${value} 年`, value: String(value) })),
      { name: '返回上级', value: BACK },
    ],
  });
  if (year === BACK) return false;
  return downloadFromResults(await (await createClient()).sugoi(parseSugoiYear(year)));
}

async function selectBookFromResults(results: BookSummary[]): Promise<string> {
  return select({
    message: '选择要下载的小说',
    loop: false,
    choices: [
      ...results.map((result) => ({
        name: `${result.id}  ${result.title}${result.author ? ` - ${result.author}` : ''}`,
        value: String(result.id),
      })),
      { name: '返回上级', value: BACK },
    ],
  });
}

async function previewAndMaybeDownload(reference: string): Promise<boolean> {
  const bookId = parseBookReference(reference);
  const { book } = await (await createClient()).getBookDetails(bookId);
  printBookInfo(book);
  const action = await select({
    message: '下一步',
    loop: false,
    choices: [
      { name: '下载这本书', value: 'download' },
      { name: '返回上级', value: BACK },
    ],
  });
  if (action === BACK) return false;
  await runDownload(bookId, {});
  return true;
}

function isBackInput(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === '' || normalized === 'q';
}
