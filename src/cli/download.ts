import { readFile } from 'node:fs/promises';
import { Listr } from 'listr2';
import { SessionStore } from '../auth/session.js';
import { parseBookReference } from '../domain/ids.js';
import { parseIllustrationMap, type IllustrationMap } from '../domain/illustration-layout.js';
import type { HttpRetryEvent } from '../http/client.js';
import { Downloader, type DownloadResult } from '../service/downloader.js';
import { Wenku8Client } from '../site/client.js';
import { userDownloadsDirectory, userWorkspaceDirectory } from '../storage/paths.js';
import { networkOptions } from './program.js';
import {
  formatHttpRetry,
  formatProgress,
  printDownloadSummary,
  printHttpStats,
  printIllustrationLayout,
} from './ui.js';

export interface DownloadCliOptions {
  output: string;
  workDir: string;
  concurrency: number;
  rateLimit: number;
  chapterRetryRounds: number;
  chapterRetryDelay: number;
  allowMissingImages?: boolean;
  relocateIllustrations?: boolean;
  illustrationMap?: string;
  httpStats?: boolean;
  verboseProgress?: boolean;
}

export const DEFAULT_OUTPUT_DIRECTORY = userDownloadsDirectory();
export const DEFAULT_WORK_DIRECTORY = userWorkspaceDirectory();

export async function createClient(
  options: Partial<DownloadCliOptions> = {},
  onRetry?: (event: HttpRetryEvent) => void,
): Promise<Wenku8Client> {
  const store = new SessionStore();
  const session = await store.load();
  if (!session) throw new Error('尚未登录，请先运行 `wenku8 login` 使用站点账号登录。');
  return new Wenku8Client({
    ...networkOptions(),
    concurrency: options.concurrency ?? 3,
    requestsPerSecond: options.rateLimit ?? 1,
    preferCurl: session.transport === 'curl',
    cookieJar: session.cookieJar,
    userAgent: session.userAgent,
    onCookiesChanged: (changes) => store.update(session, changes),
    ...(onRetry ? { onRetry } : {}),
  });
}

export async function runDownload(
  reference: string | number,
  options: Partial<DownloadCliOptions>,
): Promise<void> {
  const illustrationMap = await loadIllustrationMap(options.illustrationMap);
  const bookId = parseBookReference(String(reference));
  const labels = new Map<string, string>();
  let writeImportantLog: ((line: string) => void) | undefined;
  const client = await createClient(options, (event) => {
    if (options.verboseProgress) {
      writeImportantLog?.(formatHttpRetry(event, labels.get(event.url)));
    }
  });
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error('用户取消'));
  process.once('SIGINT', cancel);
  try {
    let result: DownloadResult | undefined;
    await new Listr(
      [
        {
          title: '下载并生成 EPUB',
          rendererOptions: { outputBar: 6 },
          task: async (_ctx, task) => {
            const importantLines: string[] = [];
            let currentProgress = '';
            const render = () => {
              task.output = [...importantLines.slice(-4), currentProgress]
                .filter(Boolean)
                .join('\n');
            };
            writeImportantLog = (line) => {
              importantLines.push(line);
              render();
            };
            result = await new Downloader(client).download(bookId, {
              outputDirectory: options.output ?? DEFAULT_OUTPUT_DIRECTORY,
              workDirectory: options.workDir ?? DEFAULT_WORK_DIRECTORY,
              chapterConcurrency: options.concurrency ?? 3,
              chapterRetryRounds: options.chapterRetryRounds ?? 2,
              chapterRetryDelayMs: options.chapterRetryDelay ?? 15_000,
              ...(options.allowMissingImages !== undefined
                ? { allowMissingImages: options.allowMissingImages }
                : {}),
              ...(options.relocateIllustrations !== undefined
                ? { relocateIllustrations: options.relocateIllustrations }
                : {}),
              ...(illustrationMap ? { illustrationMap } : {}),
              signal: controller.signal,
              onProgress: (event) => {
                if (event.sourceUrl) labels.set(event.sourceUrl, event.message);
                const line = formatProgress(event);
                if (options.verboseProgress || event.kind === 'failed' || event.kind === 'retry') {
                  currentProgress = '';
                  writeImportantLog?.(line);
                } else {
                  currentProgress = line;
                  render();
                }
              },
            });
            currentProgress = `输出 ${result.epubPath}`;
            render();
          },
        },
      ],
      { rendererOptions: { collapseSubtasks: false, formatOutput: 'truncate' } },
    ).run();
    if (result) {
      printDownloadSummary(result);
      if (result.illustrationLayout) printIllustrationLayout(result.illustrationLayout);
    }
  } finally {
    writeImportantLog = undefined;
    process.removeListener('SIGINT', cancel);
    if (options.httpStats) printHttpStats(client);
  }
}

async function loadIllustrationMap(file: string | undefined): Promise<IllustrationMap | undefined> {
  if (file === undefined) return undefined;
  if (file.trim() === '') throw new Error('--illustration-map 路径不能为空');
  return parseIllustrationMap(JSON.parse(await readFile(file, 'utf8')) as unknown);
}
