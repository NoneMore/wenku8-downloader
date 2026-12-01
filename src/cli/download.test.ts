import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ started: false, cancelled: false }));

beforeEach(() => {
  state.started = false;
  state.cancelled = false;
});

vi.mock('listr2', () => ({
  Listr: class {
    private readonly tasks: Array<{
      task: (ctx: unknown, task: { output: string }) => Promise<void>;
    }>;

    constructor(tasks: Array<{ task: (ctx: unknown, task: { output: string }) => Promise<void> }>) {
      this.tasks = tasks;
    }

    async run(): Promise<Record<string, never>> {
      for (const task of this.tasks) await task.task({}, { output: '' });
      return {};
    }
  },
}));

vi.mock('../auth/session.js', async () => {
  const { CookieJar } = await import('tough-cookie');
  return {
    SessionStore: class {
      load() {
        return Promise.resolve({
          id: '00000000-0000-4000-8000-000000000000',
          userAgent: 'synthetic',
          transport: 'node' as const,
          cookieJar: new CookieJar(),
        });
      }
      update(): Promise<void> {
        return Promise.resolve();
      }
    },
  };
});

vi.mock('../service/downloader.js', () => ({
  Downloader: class {
    async download(_bookId: number, options: { signal: AbortSignal }) {
      state.started = true;
      if (!state.cancelled) {
        return {
          book: {
            id: 42,
            title: '合成小说',
            author: '合成作者',
            description: '',
            catalogueUrl: 'https://example.test/42',
            metadata: {},
            volumes: [],
            assets: [],
          },
          epubPath: '/synthetic/42.epub',
          workspaceDirectory: '/synthetic/42',
        };
      }
      await new Promise<void>((resolve) => {
        options.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      throw options.signal.reason;
    }
  },
}));

vi.mock('./ui.js', () => ({
  formatHttpRetry: () => '',
  formatProgress: () => '',
  printDownloadSummary: () => {},
  printHttpStats: () => {},
  printIllustrationLayout: () => {},
}));

const { runDownload } = await import('./download.js');

describe('runDownload', () => {
  it('releases the SIGINT listener between repeated downloads', async () => {
    const baseline = process.listenerCount('SIGINT');
    await runDownload(42, {});
    expect(process.listenerCount('SIGINT')).toBe(baseline);
    await runDownload(42, {});
    expect(process.listenerCount('SIGINT')).toBe(baseline);
  });

  it('aborts the running download on SIGINT and releases the listener', async () => {
    const before = new Set(process.listeners('SIGINT'));
    state.cancelled = true;
    const download = runDownload(42, {});
    await vi.waitFor(() => expect(state.started).toBe(true));
    const cancel = process.listeners('SIGINT').find((listener) => !before.has(listener));
    expect(cancel).toBeDefined();
    cancel?.('SIGINT');
    await expect(download).rejects.toThrow('用户取消');
    expect(process.listenerCount('SIGINT')).toBe(before.size);
  });
});
