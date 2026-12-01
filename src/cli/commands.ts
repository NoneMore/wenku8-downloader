import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { input, password } from '@inquirer/prompts';
import type { Command } from 'commander';
import { LOGIN_TIMEOUT_MS, loginAccount } from '../auth/login.js';
import { SessionStore, sessionPath } from '../auth/session.js';
import { parseBookReference } from '../domain/ids.js';
import { inspectIllustrations, inspectionExitCode } from '../service/illustration-inspection.js';
import { userConfigDirectory } from '../storage/paths.js';
import { manifestSchema } from '../storage/schema.js';
import {
  parseNonNegativeInteger,
  parsePositiveInteger,
  parseSugoiYear,
  parseToplistSort,
} from './args.js';
import {
  DEFAULT_OUTPUT_DIRECTORY,
  DEFAULT_WORK_DIRECTORY,
  createClient,
  runDownload,
  type DownloadCliOptions,
} from './download.js';
import { checkEnvironment, runEpubCheck } from './epubcheck.js';
import { interactive, printResultsAndMaybeDownload } from './interactive.js';
import { networkOptions, program } from './program.js';
import { printBookInfo, printIllustrationReport, printStatus } from './ui.js';

interface SearchCliOptions extends DownloadCliOptions {
  author?: boolean;
  download?: boolean;
}

interface ListCliOptions extends DownloadCliOptions {
  download?: boolean;
}

export function registerCommands(): void {
  program
    .command('login')
    .description('使用站点账号登录，必要时自动打开浏览器完成验证')
    .action(async () => {
      if (!process.stdin.isTTY || !process.stdout.isTTY)
        throw new Error('账号登录需要交互终端，请在终端运行 `wenku8 login`');
      const username = await input({
        message: '站点账号（用户名或邮箱）',
        validate: (value) => (value.trim() ? true : '账号不能为空'),
      });
      const secret = await password({
        message: '密码',
        mask: '*',
        validate: (value) => (value ? true : '密码不能为空'),
      });
      const controller = new AbortController();
      const cancel = () => controller.abort(new Error('登录已取消'));
      process.once('SIGINT', cancel);
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(LOGIN_TIMEOUT_MS)]);
        const session = await loginAccount(
          { username: username.trim(), password: secret },
          {
            ...networkOptions(),
            signal,
            onBrowserRequired: () =>
              console.log(
                '站点需要验证，正在打开登录浏览器。请完成验证与登录，完成后会自动保存登录态；最多等待 5 分钟。',
              ),
          },
        );
        await new SessionStore().save(session);
        console.log('账号登录成功，登录态已保存。');
      } finally {
        process.removeListener('SIGINT', cancel);
      }
    });

  program
    .command('logout')
    .description('清除本工具保存的登录态')
    .action(async () => {
      await new SessionStore().logout();
      console.log('已清除本工具保存的登录态。');
    });

  program
    .command('config')
    .description('显示用户配置路径')
    .action(() => {
      console.log(`配置目录：${userConfigDirectory()}`);
      console.log(`登录态文件：${sessionPath()}`);
      console.log(`EPUB 输出目录：${DEFAULT_OUTPUT_DIRECTORY}`);
      console.log(`工作区目录：${DEFAULT_WORK_DIRECTORY}`);
    });

  withDownloadOptions(
    program
      .command('search')
      .description('按小说名或作者搜索')
      .argument('<keyword>', '搜索关键词')
      .option('--author', '按作者搜索')
      .option('--download', '从搜索结果中选择一本并下载'),
  ).action(async (keyword: string, options: SearchCliOptions) => {
    const results = await (
      await createClient(options)
    ).search(keyword, options.author ? 'author' : 'articlename');
    await printResultsAndMaybeDownload(results, options);
  });

  withDownloadOptions(
    program
      .command('toplist')
      .description('查看热门榜单')
      .argument('[list]', '榜单：day/month/all/good/new', 'day')
      .option('--download', '从榜单结果中选择一本并下载'),
  ).action(async (list: string, options: ListCliOptions) => {
    const sort = parseToplistSort(list);
    const results = await (await createClient(options)).toplist(sort);
    await printResultsAndMaybeDownload(results, options);
  });

  withDownloadOptions(
    program
      .command('sugoi')
      .description('查看这本轻小说真厉害榜单')
      .argument('[year]', '年份：2026 到 2005', '2026')
      .option('--download', '从榜单结果中选择一本并下载'),
  ).action(async (year: string, options: ListCliOptions) => {
    const results = await (await createClient(options)).sugoi(parseSugoiYear(year));
    await printResultsAndMaybeDownload(results, options);
  });

  program
    .command('info')
    .description('显示小说元数据')
    .argument('<book>', '小说 ID 或详情页 URL')
    .option('--json', '输出原始 JSON')
    .action(async (reference: string, options: { json?: boolean }) => {
      const { book } = await (await createClient()).getBookDetails(parseBookReference(reference));
      if (options.json) console.log(JSON.stringify(book, null, 2));
      else printBookInfo(book);
    });

  const addDownloadCommand = (name: 'download' | 'resume'): Command =>
    withDownloadOptions(
      program
        .command(name)
        .description(name === 'download' ? '下载小说并生成 EPUB' : '继续未完成的下载')
        .argument('<book>', '小说 ID 或详情页 URL'),
    ).action(async (reference: string, options: DownloadCliOptions) => {
      await runDownload(reference, options);
    });

  addDownloadCommand('download')
    .option('--relocate-illustrations', '恢复完整图片 URL 标记并报告未定位插图')
    .option('--illustration-map <file>', '按核验过的本地映射移动插图，同时恢复明确 URL');
  addDownloadCommand('resume');

  program
    .command('illustrations')
    .description('离线检查源缓存中的插图标记及可用图片')
    .argument('<book>', '小说 ID 或详情页 URL')
    .option('-w, --work-dir <directory>', '工作区目录', DEFAULT_WORK_DIRECTORY)
    .option('--json', '输出版本化 JSON 检查报告')
    .action(async (reference: string, options: { workDir: string; json?: boolean }) => {
      const report = await inspectIllustrations(parseBookReference(reference), options.workDir);
      if (options.json) console.log(JSON.stringify(report, null, 2));
      else printIllustrationReport(report);
      process.exitCode = inspectionExitCode(report);
    });

  program
    .command('status')
    .description('查看下载工作区状态')
    .argument('<book>', '小说 ID')
    .option('-w, --work-dir <directory>', '工作区目录', DEFAULT_WORK_DIRECTORY)
    .option('--json', '输出原始 JSON')
    .action(async (reference: string, options: { workDir: string; json?: boolean }) => {
      const status = await readWorkspaceStatus(reference, options.workDir);
      if (options.json) console.log(JSON.stringify(status, null, 2));
      else printStatus(status);
    });

  program
    .command('validate')
    .description('使用官方 EPUBCheck 校验 EPUB')
    .argument('<file>', 'EPUB 文件')
    .action(async (file: string) => runEpubCheck(path.resolve(file)));

  program.command('doctor').description('检查运行环境').action(checkEnvironment);

  program.action(async () => interactive());
}

function withDownloadOptions(command: Command): Command {
  return command
    .option('-o, --output <directory>', 'EPUB 输出目录', DEFAULT_OUTPUT_DIRECTORY)
    .option('-w, --work-dir <directory>', '工作区目录', DEFAULT_WORK_DIRECTORY)
    .option('-c, --concurrency <number>', '网络并发数', parsePositiveInteger, 3)
    .option('-r, --rate-limit <number>', '每秒最多请求数', parsePositiveInteger, 1)
    .option(
      '--chapter-retry-rounds <number>',
      '章节失败后的整轮自动重试次数',
      parseNonNegativeInteger,
      2,
    )
    .option(
      '--chapter-retry-delay <ms>',
      '章节自动重试轮次之间的等待毫秒数',
      parseNonNegativeInteger,
      15_000,
    )
    .option('--allow-missing-images', '允许生成缺图 EPUB')
    .option('--http-stats', '打印 HTTP 传输统计')
    .option('--verbose-progress', '显示每个章节的详细进度日志');
}

async function readWorkspaceStatus(
  reference: string,
  workDir: string,
): Promise<{
  bookId: number;
  title?: string;
  updatedAt: string;
  counts: Record<string, number>;
}> {
  const id = parseBookReference(reference);
  const file = path.resolve(workDir, String(id), 'manifest.json');
  const manifest = manifestSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  const counts = Object.values(manifest.resources).reduce<Record<string, number>>(
    (result, resource) => {
      result[resource.state] = (result[resource.state] ?? 0) + 1;
      return result;
    },
    {},
  );
  return {
    bookId: id,
    ...(manifest.title ? { title: manifest.title } : {}),
    updatedAt: manifest.updatedAt,
    counts,
  };
}
