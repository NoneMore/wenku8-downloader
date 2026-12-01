import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Asset, Book, Chapter, Volume } from '../domain/book.js';
import {
  CopyrightUnavailableError,
  IncompleteBookError,
  isAuthenticationError,
  NonRetryableHttpError,
} from '../domain/errors.js';
import { sha256 } from '../domain/ids.js';
import { EpubBuilder } from '../epub/builder.js';
import { ImageStore } from '../assets/image-store.js';
import { outputEpubPath } from '../storage/paths.js';
import { chapterSchema } from '../storage/schema.js';
import { BookWorkspace } from '../storage/workspace.js';
import { parseBookDetails, parseCatalogue } from '../site/parser.js';
import { isCopyrightUnavailable, Wenku8Client } from '../site/client.js';
import { applyIllustrationLayout, type IllustrationMap } from '../domain/illustration-layout.js';
import { prepareIllustrationLayout, type IllustrationLayoutReport } from './illustration-layout.js';

export interface DownloadOptions {
  workDirectory?: string;
  outputDirectory?: string;
  chapterConcurrency?: number;
  chapterRetryRounds?: number;
  chapterRetryDelayMs?: number;
  allowMissingImages?: boolean;
  relocateIllustrations?: boolean;
  illustrationMap?: IllustrationMap;
  signal?: AbortSignal;
  onProgress?: (event: ProgressEvent) => void;
}

export interface ProgressEvent {
  phase: 'metadata' | 'chapters' | 'images' | 'epub';
  message: string;
  kind?: 'start' | 'complete' | 'failed' | 'retry' | 'info';
  completed?: number;
  total?: number;
  sourceUrl?: string;
  error?: string;
}

export interface DownloadResult {
  book: Book;
  epubPath: string;
  workspaceDirectory: string;
  illustrationLayout?: IllustrationLayoutReport;
}

interface ChapterTask {
  volume: Volume;
  chapter: Chapter;
  index: number;
}

export class Downloader {
  constructor(
    private readonly client = new Wenku8Client(),
    private readonly epubBuilder = new EpubBuilder(),
  ) {}

  async download(bookId: number, options: DownloadOptions = {}): Promise<DownloadResult> {
    const workDirectory = path.resolve(options.workDirectory ?? 'downloads');
    const outputDirectory = path.resolve(options.outputDirectory ?? 'downloads');
    const workspace = await BookWorkspace.open(workDirectory, bookId);
    const emit = (event: ProgressEvent) => options.onProgress?.(event);

    emit({ phase: 'metadata', message: '获取小说详情' });
    const details = await this.loadDetails(workspace, bookId, options.signal);
    await workspace.setTitle(details.title);
    emit({ phase: 'metadata', message: '获取小说目录' });
    const volumes = await this.loadCatalogue(workspace, details.catalogueUrl, options.signal);

    const chapterCount = volumes.reduce((total, volume) => total + volume.chapters.length, 0);
    const chapterTasks = volumes.flatMap((volume) =>
      volume.chapters.map((chapter, index) => ({ volume, chapter, index })),
    );
    const chapterConcurrency = Math.min(
      options.chapterConcurrency ?? 3,
      Math.max(chapterTasks.length, 1),
    );
    const chapterRetryRounds = options.chapterRetryRounds ?? 2;
    let pendingChapterTasks = chapterTasks;
    let chapterFailures: Array<{ task: ChapterTask; error: unknown }> = [];
    const completedChapterIds = new Set<string>();

    for (let round = 0; round <= chapterRetryRounds; round += 1) {
      chapterFailures = [];
      const chapterAbort = new AbortController();
      const chapterSignal = options.signal
        ? AbortSignal.any([options.signal, chapterAbort.signal])
        : chapterAbort.signal;
      let nextChapterIndex = 0;
      let fatalChapterError: unknown;
      const runChapterWorker = async () => {
        while (!fatalChapterError && !chapterSignal.aborted) {
          const task = pendingChapterTasks[nextChapterIndex];
          nextChapterIndex += 1;
          if (!task) return;
          try {
            emit({
              phase: 'chapters',
              kind: 'start',
              message: chapterLabel(task),
              completed: completedChapterIds.size,
              total: chapterCount,
              sourceUrl: task.chapter.sourceUrl,
            });
            task.volume.chapters[task.index] = await this.loadChapter(
              workspace,
              task.chapter,
              chapterSignal,
            );
            completedChapterIds.add(task.chapter.id);
            emit({
              phase: 'chapters',
              kind: 'complete',
              message: chapterLabel(task),
              completed: completedChapterIds.size,
              total: chapterCount,
              sourceUrl: task.chapter.sourceUrl,
            });
          } catch (error) {
            if (error instanceof CopyrightUnavailableError || isAuthenticationError(error) || error instanceof NonRetryableHttpError) {
              emit({
                phase: 'chapters',
                kind: 'failed',
                message: chapterLabel(task),
                completed: completedChapterIds.size,
                total: chapterCount,
                sourceUrl: task.chapter.sourceUrl,
                error: errorMessage(error),
              });
              if (!fatalChapterError) {
                fatalChapterError = error;
                chapterAbort.abort(error);
                throw error;
              }
              return;
            }
            if (!chapterSignal.aborted) {
              chapterFailures.push({ task, error });
              emit({
                phase: 'chapters',
                kind: 'failed',
                message: chapterLabel(task),
                completed: completedChapterIds.size,
                total: chapterCount,
                sourceUrl: task.chapter.sourceUrl,
                error: errorMessage(error),
              });
            }
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(chapterConcurrency, pendingChapterTasks.length) }, () =>
          runChapterWorker(),
        ),
      );
      if (chapterFailures.length === 0) break;
      if (round === chapterRetryRounds) break;
      emit({
        phase: 'chapters',
        kind: 'retry',
        message: `第 ${round + 1} 轮重试 ${chapterFailures.length} 个章节`,
        completed: completedChapterIds.size,
        total: chapterCount,
      });
      await delay(options.chapterRetryDelayMs ?? 15_000, options.signal);
      pendingChapterTasks = chapterFailures.map((failure) => failure.task);
    }
    if (chapterFailures.length > 0) {
      throw new IncompleteBookError(
        chapterFailures.map(
          ({ task, error }) =>
            `${task.volume.title} / ${task.chapter.title}: ${errorMessage(error)}`,
        ),
      );
    }

    let book: Book = { ...details, volumes, assets: [] };
    const layout =
      options.relocateIllustrations || options.illustrationMap !== undefined
        ? prepareIllustrationLayout(book, options.illustrationMap)
        : undefined;
    if (layout) book = layout.book;
    const imageStore = new ImageStore(this.client.http, workspace);
    const assets = new Map<string, Promise<Asset>>();
    if (book.coverSourceUrl) {
      assets.set(
        book.coverSourceUrl,
        imageStore.acquire(book.coverSourceUrl, 'cover', options.signal),
      );
    }
    for (const volume of book.volumes) {
      for (const chapter of volume.chapters) {
        for (const block of chapter.blocks) {
          if (block.type === 'image' && block.sourceUrl && !assets.has(block.sourceUrl)) {
            assets.set(
              block.sourceUrl,
              imageStore.acquire(block.sourceUrl, 'illustration', options.signal),
            );
          }
        }
      }
    }

    let completedImages = 0;
    const acquired = new Map<string, Asset>();
    await Promise.all(
      [...assets.entries()].map(async ([url, task]) => {
        try {
          acquired.set(url, await task);
        } catch (error) {
          if (isAuthenticationError(error) || error instanceof NonRetryableHttpError) throw error;
          // Missing assets remain unresolved and are reported by the completeness validator.
        } finally {
          completedImages += 1;
          emit({
            phase: 'images',
            message: url,
            completed: completedImages,
            total: assets.size,
          });
        }
      }),
    );
    book.assets = [...acquired.values()];
    const coverAssetId = book.coverSourceUrl ? acquired.get(book.coverSourceUrl)?.id : undefined;
    if (coverAssetId) book.coverAssetId = coverAssetId;
    for (const volume of book.volumes) {
      for (const chapter of volume.chapters) {
        for (const block of chapter.blocks) {
          if (block.type === 'image' && block.sourceUrl) {
            const assetId = acquired.get(block.sourceUrl)?.id;
            if (assetId) block.assetId = assetId;
          }
        }
      }
    }
    if (layout) {
      if (layout.plan.entries.length) book = applyIllustrationLayout(book, layout.plan);
      await workspace.writeJson('illustration-layout.json', layout.report);
      emit({
        phase: 'images',
        kind: 'info',
        message: `插图布局：恢复 ${layout.report.counts.recoveredUrls}，映射 ${layout.report.counts.appliedMappings}，未映射 ${layout.report.counts.unresolvedSymbols}，URL 碎片 ${layout.report.counts.legacyUrlFragments}`,
      });
    }
    await workspace.writeBook(book);

    emit({ phase: 'epub', message: '构建并校验 EPUB' });
    const epubPath = outputEpubPath(outputDirectory, book.title);
    await workspace.attempt({
      key: 'epub',
      kind: 'epub',
      fetch: async () => {
        await this.epubBuilder.build(book, workspace.directory, epubPath, {
          allowMissingImages: options.allowMissingImages ?? false,
        });
        const output = await readFile(epubPath);
        return {
          value: undefined,
          relativePath: epubPath,
          bytes: output.byteLength,
          sha256: sha256(output),
        };
      },
    });
    return {
      book,
      epubPath,
      workspaceDirectory: workspace.directory,
      ...(layout ? { illustrationLayout: layout.report } : {}),
    };
  }

  private async loadDetails(workspace: BookWorkspace, bookId: number, signal?: AbortSignal) {
    const relativePath = 'raw/detail.html';
    const sourceUrl = `https://www.wenku8.net/book/${bookId}.htm`;
    return workspace.cached({
      key: 'detail',
      kind: 'detail',
      sourceUrl,
      read: async () =>
        (await workspace.exists(relativePath))
          ? parseBookDetails(await workspace.readText(relativePath), bookId, sourceUrl)
          : undefined,
      fetch: async () => {
        const { book, raw } = await this.client.getBookDetails(bookId, signal);
        await workspace.writeAtomic(relativePath, raw);
        return { value: book, relativePath, bytes: Buffer.byteLength(raw) };
      },
    });
  }

  private async loadCatalogue(
    workspace: BookWorkspace,
    url: string,
    signal?: AbortSignal,
  ): Promise<Volume[]> {
    const relativePath = 'raw/catalogue.html';
    return workspace.cached<Volume[]>({
      key: 'catalogue',
      kind: 'catalogue',
      sourceUrl: url,
      read: async () =>
        (await workspace.exists(relativePath))
          ? parseCatalogue(await workspace.readText(relativePath), url)
          : undefined,
      fetch: async () => {
        const { volumes, raw } = await this.client.getCatalogue(url, signal);
        await workspace.writeAtomic(relativePath, raw);
        return { value: volumes, relativePath, bytes: Buffer.byteLength(raw) };
      },
    });
  }

  private async loadChapter(
    workspace: BookWorkspace,
    chapter: Chapter,
    signal?: AbortSignal,
  ): Promise<Chapter> {
    const jsonPath = `chapters/${chapter.id}.json`;
    const rawPath = `raw/chapters/${chapter.id}.html`;
    return workspace.cached<Chapter>({
      key: `chapter:${chapter.id}`,
      kind: 'chapter',
      sourceUrl: chapter.sourceUrl,
      read: async () => {
        if (!(await workspace.exists(jsonPath))) return undefined;
        if (
          (await workspace.exists(rawPath)) &&
          isCopyrightUnavailable(await workspace.readText(rawPath))
        ) {
          throw new CopyrightUnavailableError(chapter.title, chapter.sourceUrl);
        }
        return chapterSchema.parse(await workspace.readJson(jsonPath));
      },
      fetch: async () => {
        const result = await this.client.getChapter(chapter, signal);
        await Promise.all([
          workspace.writeAtomic(rawPath, result.raw),
          workspace.writeJson(jsonPath, result.chapter),
        ]);
        return {
          value: result.chapter,
          relativePath: jsonPath,
          bytes: Buffer.byteLength(result.raw),
        };
      },
    });
  }
}

function chapterLabel(task: ChapterTask): string {
  return `${task.volume.title} / ${task.chapter.title}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(delayAbortReason(signal));
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const timeout = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timeout);
      cleanup();
      reject(signal ? delayAbortReason(signal) : new Error('用户取消'));
    };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function delayAbortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('用户取消');
}
