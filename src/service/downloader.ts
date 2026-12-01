import { readFile } from 'node:fs/promises';
import { ImageStore } from '../assets/image-store.js';
import type { Asset, Book, Chapter, Volume } from '../domain/book.js';
import {
  CopyrightUnavailableError,
  errorMessage,
  IncompleteBookError,
  isAuthenticationError,
  NonRetryableHttpError,
} from '../domain/errors.js';
import { sha256 } from '../domain/ids.js';
import { EpubBuilder } from '../epub/builder.js';
import { isCopyrightUnavailable } from '../site/client.js';
import type { Wenku8Client } from '../site/client.js';
import { parseBookDetails, parseCatalogue, type BookDetails } from '../site/parser.js';
import { outputEpubPath } from '../storage/paths.js';
import { chapterSchema } from '../storage/schema.js';
import { BookWorkspace } from '../storage/workspace.js';
import {
  locateIllustrations,
  verifyIllustrationAssets,
  type IllustrationMap,
  type IllustrationReport,
} from './illustrations.js';

export interface DownloadOptions {
  workDirectory: string;
  outputDirectory: string;
  allowMissingImages?: boolean;
  /** Optional illustration relocation; omit it to keep plain downloads unaware of layout. */
  illustrations?: { map?: IllustrationMap };
  /**
   * Cancels pending network work. EPUB assembly is the final, non-cancellable
   * step: once it starts, the build runs to completion and the download still
   * resolves successfully even if the signal is aborted midway.
   */
  signal?: AbortSignal;
  onProgress?: (event: ProgressEvent) => void;
}

export interface ProgressEvent {
  phase: 'metadata' | 'chapters' | 'images' | 'epub';
  message: string;
  kind?: 'start' | 'complete' | 'failed' | 'info';
  completed?: number;
  total?: number;
  sourceUrl?: string;
  error?: string;
}

export interface DownloadResult {
  book: Book;
  epubPath: string;
  workspaceDirectory: string;
  illustration?: IllustrationReport;
}

type EmitProgress = (event: ProgressEvent) => void;

/**
 * Download a book into its workspace and build the EPUB.
 *
 * The phases are sequential: metadata, chapters, assets, EPUB. Every phase
 * either completes fully or throws, so the EPUB is only built from a complete
 * book. User cancellation and fatal errors propagate without leaving downloads
 * running in the background.
 */
export async function downloadBook(
  client: Wenku8Client,
  bookId: number,
  options: DownloadOptions,
): Promise<DownloadResult> {
  const signal = options.signal;
  const emit: EmitProgress = (event) => options.onProgress?.(event);
  signal?.throwIfAborted();

  const workspace = await BookWorkspace.open(options.workDirectory, bookId);

  emit({ phase: 'metadata', message: '获取小说详情' });
  const details = await loadDetails(client, workspace, bookId, signal);
  await workspace.setTitle(details.title);
  emit({ phase: 'metadata', message: '获取小说目录' });
  const volumes = await loadCatalogue(client, workspace, details.catalogueUrl, signal);

  await downloadChapters(client, workspace, volumes, emit, signal);
  signal?.throwIfAborted();

  let book: Book = { ...details, volumes, assets: [] };
  const illustrations = options.illustrations;
  // Move images before asset download so every relocated URL is acquired;
  // mapped payloads can only be verified once the assets exist.
  const illustration = illustrations ? locateIllustrations(book, illustrations.map) : undefined;
  if (illustration) book = illustration.book;

  book = await downloadAssets(new ImageStore(client.http, workspace), book, emit, signal);

  if (illustration && illustrations?.map) {
    verifyIllustrationAssets(book, illustrations.map);
  }
  if (illustration) {
    await workspace.writeJson('illustration-layout.json', illustration.report);
    emit({
      phase: 'images',
      kind: 'info',
      message: `插图布局：恢复 ${illustration.report.restoredUrls}，映射 ${illustration.report.appliedMappings}，未映射 ${illustration.report.unresolvedMarkers.length}，URL 碎片 ${illustration.report.fragments.length}`,
    });
  }

  signal?.throwIfAborted();
  await workspace.writeBook(book);

  emit({ phase: 'epub', message: '构建并校验 EPUB' });
  const epubPath = outputEpubPath(options.outputDirectory, book.title);
  await buildEpub(workspace, book, epubPath, options.allowMissingImages, signal);

  return {
    book,
    epubPath,
    workspaceDirectory: workspace.directory,
    ...(illustration ? { illustration: illustration.report } : {}),
  };
}

/**
 * Download chapters one by one. Fatal errors stop immediately; other failures
 * are collected so one broken chapter does not hide the rest, and the book is
 * reported incomplete before any EPUB is built.
 */
async function downloadChapters(
  client: Wenku8Client,
  workspace: BookWorkspace,
  volumes: Volume[],
  emit: EmitProgress,
  signal?: AbortSignal,
): Promise<void> {
  const total = volumes.reduce((count, volume) => count + volume.chapters.length, 0);
  const failures: string[] = [];
  let completed = 0;
  for (const volume of volumes) {
    for (const [index, chapter] of volume.chapters.entries()) {
      signal?.throwIfAborted();
      const message = `${volume.title} / ${chapter.title}`;
      emit({
        phase: 'chapters',
        kind: 'start',
        message,
        completed,
        total,
        sourceUrl: chapter.sourceUrl,
      });
      try {
        volume.chapters[index] = await loadChapter(client, workspace, chapter, signal);
      } catch (error) {
        emit({
          phase: 'chapters',
          kind: 'failed',
          message,
          completed,
          total,
          sourceUrl: chapter.sourceUrl,
          error: errorMessage(error),
        });
        if (isFatalError(error) || signal?.aborted) throw error;
        failures.push(`${message}: ${errorMessage(error)}`);
        continue;
      }
      completed += 1;
      emit({
        phase: 'chapters',
        kind: 'complete',
        message,
        completed,
        total,
        sourceUrl: chapter.sourceUrl,
      });
    }
  }
  if (failures.length > 0) throw new IncompleteBookError(failures);
}

/**
 * Collect, deduplicate and download every image referenced by the book, then
 * link the successful assets back to the cover and image blocks. Fatal errors
 * abort the remaining downloads and propagate once all started downloads have
 * settled; other failures stay unresolved and are reported by validation.
 */
async function downloadAssets(
  store: ImageStore,
  book: Book,
  emit: EmitProgress,
  signal?: AbortSignal,
): Promise<Book> {
  const sources = new Map<string, Asset['role']>();
  if (book.coverSourceUrl) sources.set(book.coverSourceUrl, 'cover');
  for (const volume of book.volumes) {
    for (const chapter of volume.chapters) {
      for (const block of chapter.blocks) {
        if (block.type === 'image' && block.sourceUrl && !sources.has(block.sourceUrl)) {
          sources.set(block.sourceUrl, 'illustration');
        }
      }
    }
  }
  const tasks = [...sources];
  if (tasks.length === 0) return book;

  const abort = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  let completed = 0;
  const results = await Promise.allSettled(
    tasks.map(async ([sourceUrl, role]) => {
      try {
        return [sourceUrl, await store.acquire(sourceUrl, role, requestSignal)] as const;
      } catch (error) {
        if (isFatalError(error)) abort.abort(error);
        throw error;
      } finally {
        completed += 1;
        emit({
          phase: 'images',
          message: sourceUrl,
          completed,
          total: tasks.length,
        });
      }
    }),
  );

  signal?.throwIfAborted();
  const fatal = results.find(
    (result): result is PromiseRejectedResult =>
      result.status === 'rejected' && isFatalError(result.reason),
  );
  if (fatal) throw fatal.reason;

  const assets = new Map<string, Asset>();
  for (const result of results) {
    if (result.status === 'fulfilled') assets.set(result.value[0], result.value[1]);
  }
  if (book.coverSourceUrl) {
    const coverAssetId = assets.get(book.coverSourceUrl)?.id;
    if (coverAssetId) book.coverAssetId = coverAssetId;
  }
  for (const volume of book.volumes) {
    for (const chapter of volume.chapters) {
      for (const block of chapter.blocks) {
        if (block.type !== 'image' || !block.sourceUrl) continue;
        const assetId = assets.get(block.sourceUrl)?.id;
        if (assetId) block.assetId = assetId;
      }
    }
  }
  book.assets = [...assets.values()];
  return book;
}

async function buildEpub(
  workspace: BookWorkspace,
  book: Book,
  epubPath: string,
  allowMissingImages = false,
  signal?: AbortSignal,
): Promise<void> {
  const builder = new EpubBuilder();
  await workspace.attempt({
    key: 'epub',
    kind: 'epub',
    fetch: async () => {
      // Cancellation is honored up to this hand-off. Packaging is local and
      // non-cancellable, so an abort from here on is ignored deliberately.
      signal?.throwIfAborted();
      await builder.build(book, workspace.directory, epubPath, { allowMissingImages });
      const output = await readFile(epubPath);
      return {
        value: undefined,
        relativePath: epubPath,
        bytes: output.byteLength,
        sha256: sha256(output),
      };
    },
  });
}

async function loadDetails(
  client: Wenku8Client,
  workspace: BookWorkspace,
  bookId: number,
  signal?: AbortSignal,
): Promise<BookDetails> {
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
      const { book, raw } = await client.getBookDetails(bookId, signal);
      await workspace.writeAtomic(relativePath, raw);
      return { value: book, relativePath, bytes: Buffer.byteLength(raw) };
    },
  });
}

async function loadCatalogue(
  client: Wenku8Client,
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
      const { volumes, raw } = await client.getCatalogue(url, signal);
      await workspace.writeAtomic(relativePath, raw);
      return { value: volumes, relativePath, bytes: Buffer.byteLength(raw) };
    },
  });
}

async function loadChapter(
  client: Wenku8Client,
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
      const result = await client.getChapter(chapter, signal);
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

function isFatalError(error: unknown): boolean {
  return (
    error instanceof CopyrightUnavailableError ||
    error instanceof NonRetryableHttpError ||
    isAuthenticationError(error)
  );
}
