import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wenku8Client } from '../site/client.js';
import { parseBookDetails, parseCatalogue, type BookDetails } from '../site/parser.js';
import type { Chapter, Volume } from '../domain/book.js';
import {
  AuthenticationRequiredError,
  CloudflareChallengeError,
  CopyrightUnavailableError,
  IncompleteBookError,
  NonRetryableHttpError,
} from '../domain/errors.js';
import { EpubBuilder } from '../epub/builder.js';
import { manifestSchema } from '../storage/schema.js';
import { BookWorkspace } from '../storage/workspace.js';
import { downloadBook, type ProgressEvent } from './downloader.js';

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  servers.length = 0;
});

describe('downloadBook', () => {
  for (const preferCurl of [false, true]) {
    for (const challenge of [true, false]) {
      it(`handles HTTP 200 HTML image responses (${preferCurl ? 'curl' : 'Node'}, ${challenge ? 'challenge' : 'ordinary HTML'})`, async () => {
        let requests = 0;
        const server = createServer((_request, response) => {
          requests += 1;
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          response.end(
            challenge
              ? '<html><script src="/cdn-cgi/challenge-platform/test.js"></script></html>'
              : '<html><p>验证码 cf-turnstile /cdn-cgi/challenge-platform/</p></html>',
          );
        });
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Test server did not bind');
        const imageUrl = `http://127.0.0.1:${address.port}/cover.jpg`;
        const client = new Wenku8Client({ preferCurl, allowCurlFallback: false, retries: 2 });
        const raw =
          '<div id="content"><span><b>图片响应测试</b></span><div>小说作者：测试作者</div><a href="/novel/42/index.htm">目录</a><div id="contentmain">测试简介</div></div>';
        const book = parseBookDetails(raw, 42, 'https://www.wenku8.net/book/42.htm');
        book.coverSourceUrl = imageUrl;
        vi.spyOn(client, 'getBookDetails').mockResolvedValue({ raw, book });
        const catalogue =
          '<table><tr><td>第一卷</td></tr><tr><td><a href="1.htm">第一章</a></td></tr></table>';
        vi.spyOn(client, 'getCatalogue').mockResolvedValue({
          raw: catalogue,
          volumes: parseCatalogue(catalogue, book.catalogueUrl),
        });
        vi.spyOn(client, 'getChapter').mockImplementation((chapter) =>
          Promise.resolve({
            raw: '<div id="content">正文</div>',
            chapter: { ...chapter, blocks: [{ type: 'paragraph', text: '正文' }] },
          }),
        );
        const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-image-html-'));
        const build = vi.spyOn(EpubBuilder.prototype, 'build');
        const result = downloadBook(client, 42, {
          workDirectory: root,
          outputDirectory: root,
          allowMissingImages: true,
        });
        if (challenge) {
          await expect(result).rejects.toBeInstanceOf(CloudflareChallengeError);
          expect(build).not.toHaveBeenCalled();
        } else {
          const output = await result;
          expect((await readFile(output.epubPath)).byteLength).toBeGreaterThan(0);
          expect(build).toHaveBeenCalledOnce();
        }
        expect(requests).toBe(1);
        const state = manifestSchema.parse(
          JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
        );
        expect(
          Object.values(state.resources).find((resource) => resource.kind === 'cover')?.state,
        ).toBe('failed');
        expect(state.resources.epub?.state).toBe(challenge ? undefined : 'complete');
      });
    }
  }

  it.each([
    new CloudflareChallengeError('https://www.wenku8.net/cover.jpg'),
    new NonRetryableHttpError('HTTP 请求无法恢复'),
    'unreachable curl proxy',
    'unreachable curl environment proxy',
    'hanging curl proxy',
  ])(
    'propagates image authentication and proxy blocks even when missing images are allowed: %s',
    async (blocked) => {
      const environmentProxy = blocked === 'unreachable curl environment proxy';
      const hangingProxy = blocked === 'hanging curl proxy';
      let proxyUrl = 'http://127.0.0.1:1';
      let proxyRequests = 0;
      if (hangingProxy) {
        const server = createServer(() => {
          proxyRequests += 1;
        });
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Test proxy did not bind');
        proxyUrl = `http://127.0.0.1:${address.port}`;
      }
      if (environmentProxy) {
        vi.stubEnv('http_proxy', 'http://127.0.0.1:1');
        vi.stubEnv('no_proxy', '');
        vi.stubEnv('NO_PROXY', '');
      }
      const client = new Wenku8Client(
        typeof blocked === 'string'
          ? {
              preferCurl: true,
              retries: hangingProxy ? 2 : 0,
              timeoutMs: 100,
              minDelayMs: 1,
              ...(environmentProxy ? {} : { proxy: proxyUrl }),
            }
          : {},
      );
      const raw =
        '<div id="content"><span><b>封面认证测试</b></span><div>小说作者：测试作者</div><a href="/novel/42/index.htm">目录</a><div id="contentmain">测试简介</div></div>';
      const book = parseBookDetails(raw, 42, 'https://www.wenku8.net/book/42.htm');
      book.coverSourceUrl = `${environmentProxy || hangingProxy ? 'http' : 'https'}://www.wenku8.net/cover.jpg`;
      vi.spyOn(client, 'getBookDetails').mockResolvedValue({ raw, book });
      vi.spyOn(client, 'getCatalogue').mockResolvedValue({ raw: '<table></table>', volumes: [] });
      if (typeof blocked !== 'string') vi.spyOn(client.http, 'bytes').mockRejectedValue(blocked);
      const build = vi.spyOn(EpubBuilder.prototype, 'build');
      const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-image-auth-'));
      const download = downloadBook(client, 42, {
        workDirectory: root,
        outputDirectory: root,
        allowMissingImages: true,
      });
      if (typeof blocked === 'string')
        await expect(download).rejects.toBeInstanceOf(NonRetryableHttpError);
      else await expect(download).rejects.toBe(blocked);
      expect(build).not.toHaveBeenCalled();
      if (hangingProxy) {
        expect(proxyRequests).toBe(1);
        expect(client.http.stats().automaticRetries).toBe(0);
      }
    },
  );

  for (const blocked of [
    new AuthenticationRequiredError(),
    new CloudflareChallengeError('https://www.wenku8.net/novel/42/2.htm'),
    new NonRetryableHttpError('HTTP 请求无法恢复'),
  ]) {
    it('stops on authentication or proxy failure and reuses completed chapters after recovery', async () => {
      const client = new Wenku8Client();
      const catalogueUrl = 'https://www.wenku8.net/novel/42/index.htm';
      const raw =
        '<div id="content"><span><b>认证恢复测试</b></span><div>小说作者：测试作者</div><a href="/novel/42/index.htm">目录</a><div id="contentmain">测试简介</div></div>';
      vi.spyOn(client, 'getBookDetails').mockResolvedValue({
        raw,
        book: parseBookDetails(raw, 42, 'https://www.wenku8.net/book/42.htm'),
      });
      const catalogue =
        '<table><tr><td colspan="4">第一卷</td></tr><tr><td><a href="1.htm">第一章</a></td><td><a href="2.htm">第二章</a></td><td><a href="3.htm">第三章</a></td></tr></table>';
      vi.spyOn(client, 'getCatalogue').mockResolvedValue({
        raw: catalogue,
        volumes: parseCatalogue(catalogue, catalogueUrl),
      });
      let signedIn = false;
      const chapter = vi.spyOn(client, 'getChapter').mockImplementation((item) => {
        if (!signedIn && item.title === '第二章') return Promise.reject(blocked);
        return Promise.resolve({
          raw: '<div id="content">正文</div>',
          chapter: { ...item, blocks: [{ type: 'paragraph', text: '正文' }] },
        });
      });
      const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-auth-resume-'));
      const build = vi.spyOn(EpubBuilder.prototype, 'build');
      await expect(
        downloadBook(client, 42, { workDirectory: root, outputDirectory: root }),
      ).rejects.toBe(blocked);
      expect(chapter.mock.calls.map(([item]) => item.title)).toEqual(['第一章', '第二章']);
      expect(build).not.toHaveBeenCalled();
      const state = manifestSchema.parse(
        JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
      );
      expect(
        Object.values(state.resources).filter(
          (resource) => resource.kind === 'chapter' && resource.state === 'complete',
        ),
      ).toHaveLength(1);
      signedIn = true;
      chapter.mockClear();
      await downloadBook(client, 42, { workDirectory: root, outputDirectory: root });
      expect(chapter.mock.calls.map(([item]) => item.title)).toEqual(['第二章', '第三章']);
      expect(build).toHaveBeenCalledOnce();
      const [firstChapter, secondChapter] = parseCatalogue(catalogue, catalogueUrl).flatMap(
        (volume) => volume.chapters,
      );
      const resumed = manifestSchema.parse(
        JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
      );
      expect(resumed.resources[`chapter:${firstChapter!.id}`]).toMatchObject({
        state: 'complete',
        attempts: 1,
      });
      expect(resumed.resources[`chapter:${secondChapter!.id}`]).toMatchObject({
        state: 'complete',
        attempts: 2,
      });
    });
  }

  it('downloads assets, builds an EPUB and reuses the completed workspace', async () => {
    const image = await sharp({
      create: { width: 10, height: 10, channels: 3, background: '#336699' },
    })
      .png()
      .toBuffer();
    let imageRequests = 0;
    const server = createServer((_request, response) => {
      imageRequests += 1;
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(image);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not bind');
    const imageUrl = `http://127.0.0.1:${address.port}/image.png`;

    class FixtureClient extends Wenku8Client {
      constructor() {
        super({ concurrency: 2, retries: 0, timeoutMs: 2_000, requestsPerSecond: 20 });
      }

      override getBookDetails(bookId: number): Promise<{ book: BookDetails; raw: string }> {
        const raw = `<div id="content"><span><b>端到端测试</b></span><div>小说作者：测试作者</div><img src="${imageUrl}"><a href="/novel/42/index.htm">目录</a><div id="contentmain">测试简介</div></div>`;
        return Promise.resolve({
          raw,
          book: parseBookDetails(raw, bookId, `https://www.wenku8.net/book/${bookId}.htm`),
        });
      }

      override getCatalogue(): Promise<{ volumes: Volume[]; raw: string }> {
        const raw =
          '<table><tr><td colspan="4">第一卷</td></tr><tr><td><a href="1.htm">第一章</a></td></tr></table>';
        return Promise.resolve({
          raw,
          volumes: parseCatalogue(raw, 'https://www.wenku8.net/novel/42/index.htm'),
        });
      }

      override getChapter(chapter: Chapter): Promise<{ chapter: Chapter; raw: string }> {
        return Promise.resolve({
          raw: '<div id="content">正文</div>',
          chapter: {
            ...chapter,
            blocks: [
              { type: 'paragraph', text: '正文' },
              { type: 'image', sourceUrl: imageUrl, alt: '插图' },
            ],
          },
        });
      }
    }

    const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-download-'));
    const client = new FixtureClient();
    const first = await downloadBook(client, 42, { workDirectory: root, outputDirectory: root });
    expect((await readFile(first.epubPath)).byteLength).toBeGreaterThan(1000);
    expect(imageRequests).toBe(1);

    const second = await downloadBook(client, 42, { workDirectory: root, outputDirectory: root });
    expect(second.epubPath).toBe(first.epubPath);
    expect(imageRequests).toBe(1);
    const manifest = manifestSchema.parse(
      JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
    );
    expect(manifest.resources.epub?.state).toBe('complete');
    expect(
      Object.values(manifest.resources).every((resource) => resource.state === 'complete'),
    ).toBe(true);
    expect(manifest.resources.detail).toMatchObject({ state: 'complete', attempts: 1 });
    expect(manifest.resources.catalogue).toMatchObject({ state: 'complete', attempts: 1 });
    expect(manifest.resources.epub?.attempts).toBe(2);
    for (const resource of Object.values(manifest.resources)) {
      if (resource.kind === 'chapter' || resource.kind === 'image')
        expect(resource).toMatchObject({ state: 'complete', attempts: 1 });
    }

    const chapterId = first.book.volumes[0]!.chapters[0]!.id;
    await rm(path.join(root, '42', 'raw', 'detail.html'));
    await rm(path.join(root, '42', 'chapters', `${chapterId}.json`));
    await downloadBook(client, 42, { workDirectory: root, outputDirectory: root });
    const recovered = manifestSchema.parse(
      JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
    );
    expect(imageRequests).toBe(1);
    expect(recovered.resources.detail).toMatchObject({ state: 'complete', attempts: 2 });
    expect(recovered.resources[`chapter:${chapterId}`]).toMatchObject({
      state: 'complete',
      attempts: 2,
    });
    expect(recovered.resources.epub?.attempts).toBe(3);
  });

  it('stops immediately when a chapter is unavailable for copyright reasons', async () => {
    let chapterRequests = 0;

    class CopyrightClient extends Wenku8Client {
      constructor() {
        super({ concurrency: 2, retries: 0, timeoutMs: 2_000, requestsPerSecond: 20 });
      }

      override getBookDetails(bookId: number): Promise<{ book: BookDetails; raw: string }> {
        const raw = `<div id="content"><span><b>版权测试</b></span><div>小说作者：测试作者</div><a href="/novel/42/index.htm">目录</a><div id="contentmain">测试简介</div></div>`;
        return Promise.resolve({
          raw,
          book: parseBookDetails(raw, bookId, `https://www.wenku8.net/book/${bookId}.htm`),
        });
      }

      override getCatalogue(): Promise<{ volumes: Volume[]; raw: string }> {
        const raw = `<table>
          <tr><td colspan="4">第一卷</td></tr>
          <tr>
            <td><a href="1.htm">第一章</a></td>
            <td><a href="2.htm">第二章</a></td>
            <td><a href="3.htm">第三章</a></td>
            <td><a href="4.htm">第四章</a></td>
            <td><a href="5.htm">第五章</a></td>
          </tr>
        </table>`;
        return Promise.resolve({
          raw,
          volumes: parseCatalogue(raw, 'https://www.wenku8.net/novel/42/index.htm'),
        });
      }

      override async getChapter(
        chapter: Chapter,
        signal?: AbortSignal,
      ): Promise<{ chapter: Chapter; raw: string }> {
        chapterRequests += 1;
        if (chapter.title !== '第一章') {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        throw new CopyrightUnavailableError(chapter.title, chapter.sourceUrl);
      }
    }

    const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-copyright-'));
    await expect(
      downloadBook(new CopyrightClient(), 42, { workDirectory: root, outputDirectory: root }),
    ).rejects.toThrow(/因版权问题/);
    expect(chapterRequests).toBeLessThanOrEqual(2);
  });

  it('collects chapter failures, skips the EPUB and resumes with completed chapters', async () => {
    const attempts = new Map<string, number>();

    class FlakyClient extends Wenku8Client {
      constructor() {
        super({ concurrency: 1, retries: 0, timeoutMs: 2_000, requestsPerSecond: 20 });
      }

      override getBookDetails(bookId: number): Promise<{ book: BookDetails; raw: string }> {
        const raw = `<div id="content"><span><b>失败收集测试</b></span><div>小说作者：测试作者</div><a href="/novel/42/index.htm">目录</a><div id="contentmain">测试简介</div></div>`;
        return Promise.resolve({
          raw,
          book: parseBookDetails(raw, bookId, `https://www.wenku8.net/book/${bookId}.htm`),
        });
      }

      override getCatalogue(): Promise<{ volumes: Volume[]; raw: string }> {
        const raw = `<table>
          <tr><td colspan="4">第一卷</td></tr>
          <tr>
            <td><a href="1.htm">第一章</a></td>
            <td><a href="2.htm">第二章</a></td>
          </tr>
        </table>`;
        return Promise.resolve({
          raw,
          volumes: parseCatalogue(raw, 'https://www.wenku8.net/novel/42/index.htm'),
        });
      }

      override getChapter(chapter: Chapter): Promise<{ chapter: Chapter; raw: string }> {
        const attempt = (attempts.get(chapter.id) ?? 0) + 1;
        attempts.set(chapter.id, attempt);
        if (chapter.title === '第一章' && attempt === 1) {
          return Promise.reject(new Error('HTTP 429 for test'));
        }
        return Promise.resolve({
          raw: '<div id="content">正文</div>',
          chapter: {
            ...chapter,
            blocks: [{ type: 'paragraph', text: `${chapter.title}正文` }],
          },
        });
      }
    }

    const events: ProgressEvent[] = [];
    const build = vi.spyOn(EpubBuilder.prototype, 'build');
    const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-chapter-failure-'));
    const client = new FlakyClient();
    const download = downloadBook(client, 42, {
      workDirectory: root,
      outputDirectory: root,
      onProgress: (event) => events.push(event),
    });
    await expect(download).rejects.toBeInstanceOf(IncompleteBookError);
    await expect(download).rejects.toThrow(/第一章: HTTP 429 for test/);
    expect(build).not.toHaveBeenCalled();
    expect(
      events.filter((event) => event.phase === 'chapters' && event.kind === 'failed'),
    ).toMatchObject([{ completed: 0, total: 2 }]);
    expect(
      events
        .filter((event) => event.phase === 'chapters' && event.kind === 'complete')
        .map((event) => event.completed),
    ).toEqual([1]);
    const manifest = manifestSchema.parse(
      JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
    );
    const chapters = Object.values(manifest.resources).filter(
      (resource) => resource.kind === 'chapter',
    );
    expect(chapters.map((resource) => resource.state).sort()).toEqual(['complete', 'failed']);
    expect(manifest.resources.epub).toBeUndefined();

    await downloadBook(client, 42, { workDirectory: root, outputDirectory: root });
    expect(build).toHaveBeenCalledOnce();
    const resumed = manifestSchema.parse(
      JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
    );
    const resumedChapters = Object.values(resumed.resources).filter(
      (resource) => resource.kind === 'chapter',
    );
    expect(resumedChapters.every((resource) => resource.state === 'complete')).toBe(true);
    expect(resumedChapters.map((resource) => resource.attempts).sort()).toEqual([1, 2]);
  });

  it('cancels an in-flight chapter without starting later chapters or the EPUB', async () => {
    class CancellableClient extends Wenku8Client {
      readonly chapterCalls: string[] = [];
      hangChapter = true;

      constructor() {
        super({ concurrency: 1, retries: 0, timeoutMs: 2_000, requestsPerSecond: 20 });
      }

      override getBookDetails(bookId: number): Promise<{ book: BookDetails; raw: string }> {
        const raw = `<div id="content"><span><b>取消测试</b></span><div>小说作者：测试作者</div><a href="/novel/42/index.htm">目录</a><div id="contentmain">测试简介</div></div>`;
        return Promise.resolve({
          raw,
          book: parseBookDetails(raw, bookId, `https://www.wenku8.net/book/${bookId}.htm`),
        });
      }

      override getCatalogue(): Promise<{ volumes: Volume[]; raw: string }> {
        const raw = `<table>
          <tr><td colspan="3">第一卷</td></tr>
          <tr>
            <td><a href="1.htm">第一章</a></td>
            <td><a href="2.htm">第二章</a></td>
            <td><a href="3.htm">第三章</a></td>
          </tr>
        </table>`;
        return Promise.resolve({
          raw,
          volumes: parseCatalogue(raw, 'https://www.wenku8.net/novel/42/index.htm'),
        });
      }

      override getChapter(
        chapter: Chapter,
        signal?: AbortSignal,
      ): Promise<{ chapter: Chapter; raw: string }> {
        this.chapterCalls.push(chapter.title);
        if (chapter.title !== '第二章' || !this.hangChapter) {
          return Promise.resolve({
            raw: '<div id="content">正文</div>',
            chapter: { ...chapter, blocks: [{ type: 'paragraph', text: '正文' }] },
          });
        }
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('用户取消')), { once: true });
        });
      }
    }

    const controller = new AbortController();
    const build = vi.spyOn(EpubBuilder.prototype, 'build');
    const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-cancel-chapter-'));
    const client = new CancellableClient();
    const download = downloadBook(client, 42, {
      workDirectory: root,
      outputDirectory: root,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(client.chapterCalls).toEqual(['第一章', '第二章']));
    controller.abort(new Error('用户取消'));
    await expect(download).rejects.toThrow('用户取消');
    expect(client.chapterCalls).toEqual(['第一章', '第二章']);
    expect(build).not.toHaveBeenCalled();
    const manifest = manifestSchema.parse(
      JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
    );
    const chapters = Object.values(manifest.resources).filter(
      (resource) => resource.kind === 'chapter',
    );
    expect(chapters).toHaveLength(2);
    expect(chapters.map((resource) => resource.state).sort()).toEqual(['complete', 'failed']);

    client.hangChapter = false;
    await downloadBook(client, 42, { workDirectory: root, outputDirectory: root });
    expect(client.chapterCalls).toEqual(['第一章', '第二章', '第二章', '第三章']);
    expect(build).toHaveBeenCalledOnce();
  });

  it('cancels image downloads, keeps settled assets and builds only on resume', async () => {
    const image = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#224466' },
    })
      .png()
      .toBuffer();
    let firstRequests = 0;
    let secondRequests = 0;
    let hangSecond = true;
    const secondResponses: ServerResponse[] = [];
    const server = createServer((request, response) => {
      if (request.url === '/first.png') {
        firstRequests += 1;
        response.writeHead(200, { 'content-type': 'image/png' });
        response.end(image);
        return;
      }
      secondRequests += 1;
      if (hangSecond) {
        secondResponses.push(response);
        return;
      }
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(image);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not bind');
    const firstImageUrl = `http://127.0.0.1:${address.port}/first.png`;
    const secondImageUrl = `http://127.0.0.1:${address.port}/second.png`;

    class ImageClient extends Wenku8Client {
      constructor() {
        super({ concurrency: 2, retries: 0, timeoutMs: 2_000, requestsPerSecond: 20 });
      }

      override getBookDetails(bookId: number): Promise<{ book: BookDetails; raw: string }> {
        const raw = `<div id="content"><span><b>取消图片测试</b></span><div>小说作者：测试作者</div><a href="/novel/42/index.htm">目录</a><div id="contentmain">测试简介</div></div>`;
        return Promise.resolve({
          raw,
          book: parseBookDetails(raw, bookId, `https://www.wenku8.net/book/${bookId}.htm`),
        });
      }

      override getCatalogue(): Promise<{ volumes: Volume[]; raw: string }> {
        const raw = `<table><tr><td colspan="2">第一卷</td></tr><tr><td><a href="1.htm">第一章</a></td><td><a href="2.htm">第二章</a></td></tr></table>`;
        return Promise.resolve({
          raw,
          volumes: parseCatalogue(raw, 'https://www.wenku8.net/novel/42/index.htm'),
        });
      }

      override getChapter(chapter: Chapter): Promise<{ chapter: Chapter; raw: string }> {
        const sourceUrl = chapter.title === '第一章' ? firstImageUrl : secondImageUrl;
        return Promise.resolve({
          raw: '<div id="content">正文</div>',
          chapter: {
            ...chapter,
            blocks: [
              { type: 'paragraph', text: '正文' },
              { type: 'image', sourceUrl, alt: '插图' },
            ],
          },
        });
      }
    }

    const controller = new AbortController();
    const build = vi.spyOn(EpubBuilder.prototype, 'build');
    const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-cancel-images-'));
    const client = new ImageClient();
    const download = downloadBook(client, 42, {
      workDirectory: root,
      outputDirectory: root,
      signal: controller.signal,
    });
    await vi.waitFor(() => {
      expect(firstRequests).toBe(1);
      expect(secondRequests).toBe(1);
    });
    controller.abort(new Error('用户取消'));
    await expect(download).rejects.toThrow('用户取消');
    expect(build).not.toHaveBeenCalled();
    expect(secondRequests).toBe(1);
    for (const response of secondResponses) response.destroy();

    const manifest = manifestSchema.parse(
      JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
    );
    const images = Object.values(manifest.resources).filter(
      (resource) => resource.kind === 'image',
    );
    expect(images.map((resource) => resource.state).sort()).toEqual(['complete', 'failed']);
    expect(manifest.resources.epub).toBeUndefined();

    hangSecond = false;
    await downloadBook(client, 42, { workDirectory: root, outputDirectory: root });
    expect(build).toHaveBeenCalledOnce();
    expect(firstRequests).toBe(1);
    expect(secondRequests).toBe(2);
  });

  it('finishes an already-started EPUB build after cancellation', async () => {
    const client = new Wenku8Client();
    const raw =
      '<div id="content"><span><b>构建取消失败测试</b></span><div>小说作者：测试作者</div><a href="/novel/42/index.htm">目录</a><div id="contentmain">测试简介</div></div>';
    vi.spyOn(client, 'getBookDetails').mockResolvedValue({
      raw,
      book: parseBookDetails(raw, 42, 'https://www.wenku8.net/book/42.htm'),
    });
    const catalogue =
      '<table><tr><td colspan="2">第一卷</td></tr><tr><td><a href="1.htm">第一章</a></td></tr></table>';
    vi.spyOn(client, 'getCatalogue').mockResolvedValue({
      raw: catalogue,
      volumes: parseCatalogue(catalogue, 'https://www.wenku8.net/novel/42/index.htm'),
    });
    vi.spyOn(client, 'getChapter').mockImplementation((chapter) =>
      Promise.resolve({
        raw: '<div id="content">正文</div>',
        chapter: { ...chapter, blocks: [{ type: 'paragraph', text: '正文' }] },
      }),
    );

    const controller = new AbortController();
    const originalBuild = EpubBuilder.prototype.build.bind(new EpubBuilder());
    let buildCalls = 0;
    vi.spyOn(EpubBuilder.prototype, 'build').mockImplementation(
      (book, workspaceDirectory, outputPath, buildOptions) => {
        buildCalls += 1;
        controller.abort(new Error('用户取消'));
        return originalBuild(book, workspaceDirectory, outputPath, buildOptions);
      },
    );

    const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-cancel-epub-'));
    const result = await downloadBook(client, 42, {
      workDirectory: root,
      outputDirectory: root,
      signal: controller.signal,
    });
    expect(buildCalls).toBe(1);
    expect(controller.signal.aborted).toBe(true);
    expect((await readFile(result.epubPath)).byteLength).toBeGreaterThan(0);
    const manifest = manifestSchema.parse(
      JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
    );
    expect(manifest.resources.epub?.state).toBe('complete');
  });

  it('keeps rejecting a cached chapter whose raw page reports copyright unavailability', async () => {
    const details =
      '<div id="content"><span><b>版权缓存测试</b></span><div>小说作者：测试作者</div><a href="/novel/42/index.htm">目录</a><div id="contentmain">测试简介</div></div>';
    const book = parseBookDetails(details, 42, 'https://www.wenku8.net/book/42.htm');
    const catalogue =
      '<table><tr><td colspan="2">第一卷</td></tr><tr><td><a href="1.htm">第一章</a></td></tr></table>';
    const chapter = parseCatalogue(catalogue, book.catalogueUrl).flatMap(
      (volume) => volume.chapters,
    )[0]!;
    const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-copyright-cache-'));
    const workspace = await BookWorkspace.open(root, 42);
    await workspace.writeAtomic('raw/detail.html', details);
    await workspace.mark('detail', {
      kind: 'detail',
      sourceUrl: book.sourceUrl,
      relativePath: 'raw/detail.html',
      state: 'complete',
      attempts: 1,
    });
    await workspace.writeAtomic('raw/catalogue.html', catalogue);
    await workspace.mark('catalogue', {
      kind: 'catalogue',
      sourceUrl: book.catalogueUrl,
      relativePath: 'raw/catalogue.html',
      state: 'complete',
      attempts: 1,
    });
    await workspace.writeAtomic(
      `raw/chapters/${chapter.id}.html`,
      '<html>因版权问题，文库不再提供该章节阅读</html>',
    );
    await workspace.writeJson(`chapters/${chapter.id}.json`, chapter);
    await workspace.mark(`chapter:${chapter.id}`, {
      kind: 'chapter',
      sourceUrl: chapter.sourceUrl,
      relativePath: `chapters/${chapter.id}.json`,
      state: 'complete',
      attempts: 1,
    });
    const client = new Wenku8Client();
    vi.spyOn(client.http, 'text').mockRejectedValue(new Error('Network forbidden'));
    const getChapter = vi.spyOn(client, 'getChapter');
    await expect(
      downloadBook(client, 42, { workDirectory: root, outputDirectory: root }),
    ).rejects.toBeInstanceOf(CopyrightUnavailableError);
    expect(getChapter).not.toHaveBeenCalled();
    const manifest = manifestSchema.parse(
      JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
    );
    expect(manifest.resources[`chapter:${chapter.id}`]).toMatchObject({
      state: 'complete',
      attempts: 1,
    });
  });
});
