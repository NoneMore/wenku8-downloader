import { mkdtemp, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { manifestSchema } from './schema.js';
import { BookWorkspace, readManifest } from './workspace.js';

async function openWorkspace(): Promise<BookWorkspace> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-workspace-'));
  return BookWorkspace.open(root, 42);
}

function cachedDetail(workspace: BookWorkspace, fetch: () => Promise<{ value: string }>) {
  return workspace.cached({
    key: 'detail',
    kind: 'detail',
    read: async () =>
      (await workspace.exists('raw/detail.html'))
        ? workspace.readText('raw/detail.html')
        : undefined,
    fetch,
  });
}

describe('BookWorkspace', () => {
  it('serializes concurrent manifest updates without losing resources', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wenku8-workspace-'));
    const workspace = await BookWorkspace.open(root, 42);
    await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        workspace.mark(`chapter:${index}`, {
          kind: 'chapter',
          state: 'complete',
          attempts: 1,
          relativePath: `chapters/${index}.json`,
        }),
      ),
    );
    const manifest = manifestSchema.parse(
      JSON.parse(await readFile(path.join(root, '42', 'manifest.json'), 'utf8')),
    );
    expect(Object.keys(manifest.resources)).toHaveLength(30);
  });

  it('records every concurrently cached resource with a single attempt', async () => {
    const workspace = await openWorkspace();
    const values = await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        workspace.cached({
          key: `chapter:${index}`,
          kind: 'chapter',
          read: () => Promise.resolve(undefined),
          fetch: () => Promise.resolve({ value: index, relativePath: `chapters/${index}.json` }),
        }),
      ),
    );
    expect(values).toEqual(Array.from({ length: 30 }, (_, index) => index));
    const resources = Object.values((await readManifest(workspace.directory)).resources);
    expect(resources).toHaveLength(30);
    expect(resources.every((resource) => resource.state === 'complete')).toBe(true);
    expect(resources.every((resource) => resource.attempts === 1)).toBe(true);
  });

  it('reuses cached content without fetching or counting an attempt', async () => {
    const workspace = await openWorkspace();
    await workspace.writeAtomic('raw/detail.html', 'cached html');
    await workspace.mark('detail', {
      kind: 'detail',
      state: 'complete',
      attempts: 3,
      relativePath: 'raw/detail.html',
    });
    const fetch = vi.fn(() => Promise.resolve({ value: 'fresh html' }));
    expect(await cachedDetail(workspace, fetch)).toBe('cached html');
    expect(fetch).not.toHaveBeenCalled();
    expect((await readManifest(workspace.directory)).resources.detail?.attempts).toBe(3);
  });

  it('fetches again when the cached file disappeared and counts one attempt', async () => {
    const workspace = await openWorkspace();
    await workspace.mark('detail', { kind: 'detail', state: 'complete', attempts: 1 });
    const fetch = vi.fn(() =>
      Promise.resolve({ value: 'fresh html', relativePath: 'raw/detail.html', bytes: 10 }),
    );
    expect(await cachedDetail(workspace, fetch)).toBe('fresh html');
    expect(fetch).toHaveBeenCalledOnce();
    expect((await readManifest(workspace.directory)).resources.detail).toMatchObject({
      kind: 'detail',
      state: 'complete',
      attempts: 2,
      relativePath: 'raw/detail.html',
      bytes: 10,
    });
  });

  it('does not treat cache read errors as cache misses', async () => {
    const workspace = await openWorkspace();
    await workspace.mark('detail', { kind: 'detail', state: 'complete', attempts: 1 });
    const fetch = vi.fn(() => Promise.resolve({ value: 'fresh html' }));
    await expect(
      workspace.cached({
        key: 'detail',
        kind: 'detail',
        read: () =>
          Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' })),
        fetch,
      }),
    ).rejects.toThrow('permission denied');
    expect(fetch).not.toHaveBeenCalled();
    expect((await readManifest(workspace.directory)).resources.detail?.state).toBe('complete');
  });

  it('records failed instead of complete when writing the resource fails', async () => {
    const workspace = await openWorkspace();
    const write = workspace.writeAtomic.bind(workspace);
    vi.spyOn(workspace, 'writeAtomic').mockImplementation(async (relativePath, data) => {
      if (relativePath === 'raw/detail.html') throw new Error('disk full');
      return write(relativePath, data);
    });
    await expect(
      cachedDetail(workspace, async () => {
        await workspace.writeAtomic('raw/detail.html', 'fresh html');
        return { value: 'fresh html' };
      }),
    ).rejects.toThrow('disk full');
    const record = (await readManifest(workspace.directory)).resources.detail;
    expect(record).toMatchObject({ state: 'failed', attempts: 1, error: 'disk full' });
    expect(record?.relativePath).toBeUndefined();
  });

  it('propagates manifest write failures instead of swallowing them', async () => {
    const workspace = await openWorkspace();
    const write = workspace.writeAtomic.bind(workspace);
    vi.spyOn(workspace, 'writeAtomic').mockImplementation(async (relativePath, data) => {
      if (relativePath === 'manifest.json') throw new Error('manifest readonly');
      return write(relativePath, data);
    });
    await expect(
      workspace.mark('detail', { kind: 'detail', state: 'running', attempts: 1 }),
    ).rejects.toThrow('manifest readonly');
  });

  it('reads an existing manifest without creating or rewriting the workspace', async () => {
    const workspace = await openWorkspace();
    await workspace.mark('detail', { kind: 'detail', state: 'complete', attempts: 1 });
    const before = await readFile(workspace.manifestPath, 'utf8');
    expect((await readManifest(workspace.directory)).resources.detail?.state).toBe('complete');
    expect(await readFile(workspace.manifestPath, 'utf8')).toBe(before);
    const missing = path.join(path.dirname(workspace.directory), '7');
    await expect(readManifest(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
