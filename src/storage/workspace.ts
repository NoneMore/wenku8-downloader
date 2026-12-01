import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Book } from '../domain/book.js';
import { manifestSchema, type Manifest, type ResourceRecord } from './schema.js';

const MANIFEST = 'manifest.json';

const now = () => new Date().toISOString();

/** Read the manifest of an existing workspace without creating or changing anything. */
export async function readManifest(directory: string): Promise<Manifest> {
  const raw = await readFile(path.join(directory, MANIFEST), 'utf8');
  return manifestSchema.parse(JSON.parse(raw));
}

export function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** What a fetch produced and what must be recorded once the resource is durable. */
export interface FetchedResource<T> {
  value: T;
  relativePath?: string;
  bytes?: number;
  sha256?: string;
}

export interface ResourceTask<T> {
  key: string;
  kind: ResourceRecord['kind'];
  sourceUrl?: string;
  /** Fetch and persist the resource. Only resolve after the resource is written. */
  fetch: () => Promise<FetchedResource<T>>;
}

export interface CachedResource<T> extends ResourceTask<T> {
  /** Return the cached value, or undefined when the cached files are unusable. */
  read: (record: ResourceRecord) => Promise<T | undefined>;
}

export class BookWorkspace {
  readonly directory: string;
  readonly manifestPath: string;
  private manifestWrite = Promise.resolve();

  private constructor(
    rootDirectory: string,
    readonly bookId: number,
    private manifest: Manifest,
  ) {
    this.directory = path.resolve(rootDirectory, String(bookId));
    this.manifestPath = path.join(this.directory, MANIFEST);
  }

  static async open(rootDirectory: string, bookId: number): Promise<BookWorkspace> {
    const directory = path.resolve(rootDirectory, String(bookId));
    let manifest: Manifest;
    try {
      manifest = await readManifest(directory);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      const timestamp = now();
      manifest = {
        version: 1,
        bookId,
        createdAt: timestamp,
        updatedAt: timestamp,
        resources: {},
      };
    }

    const workspace = new BookWorkspace(rootDirectory, bookId, manifest);
    await Promise.all([
      mkdir(path.join(directory, 'raw', 'chapters'), { recursive: true }),
      mkdir(path.join(directory, 'assets', 'images'), { recursive: true }),
      mkdir(path.join(directory, 'chapters'), { recursive: true }),
      mkdir(path.join(directory, 'epub'), { recursive: true }),
    ]);
    await workspace.saveManifest();
    return workspace;
  }

  snapshot(): Manifest {
    return structuredClone(this.manifest);
  }

  /** Reuse a completed resource when its cached files are still usable, otherwise fetch it. */
  async cached<T>(resource: CachedResource<T>): Promise<T> {
    const record = this.manifest.resources[resource.key];
    if (record?.state === 'complete') {
      const cached = await resource.read(record);
      if (cached !== undefined) return cached;
    }
    return this.attempt(resource);
  }

  /** Track one fetch attempt, recording failed and complete states in the manifest. */
  async attempt<T>({ key, kind, sourceUrl, fetch }: ResourceTask<T>): Promise<T> {
    const attempts = (this.manifest.resources[key]?.attempts ?? 0) + 1;
    const target = { kind, ...(sourceUrl === undefined ? {} : { sourceUrl }) };
    await this.mark(key, { ...target, state: 'running', attempts });
    try {
      const { value, relativePath, bytes, sha256: digest } = await fetch();
      await this.mark(key, {
        ...target,
        state: 'complete',
        attempts,
        ...(relativePath === undefined ? {} : { relativePath }),
        ...(bytes === undefined ? {} : { bytes }),
        ...(digest === undefined ? {} : { sha256: digest }),
      });
      return value;
    } catch (error) {
      await this.mark(key, { ...target, state: 'failed', attempts, error: errorMessage(error) });
      throw error;
    }
  }

  async mark(
    key: string,
    update: Omit<ResourceRecord, 'key' | 'updatedAt'>,
  ): Promise<ResourceRecord> {
    const record: ResourceRecord = { ...update, key, updatedAt: now() };
    this.manifest.resources[key] = record;
    await this.saveManifest();
    return record;
  }

  async setTitle(title: string): Promise<void> {
    this.manifest.title = title;
    await this.saveManifest();
  }

  async writeJson(relativePath: string, value: unknown): Promise<void> {
    await this.writeAtomic(relativePath, `${JSON.stringify(value, null, 2)}\n`);
  }

  async readText(relativePath: string): Promise<string> {
    return readFile(this.resolve(relativePath), 'utf8');
  }

  async readJson(relativePath: string): Promise<unknown> {
    return JSON.parse(await this.readText(relativePath)) as unknown;
  }

  async writeAtomic(relativePath: string, data: string | Uint8Array): Promise<string> {
    const target = this.resolve(relativePath);
    const temporary = `${target}.part-${process.pid}`;
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(temporary, data);
    await rename(temporary, target);
    return target;
  }

  async writeBook(book: Book): Promise<void> {
    await this.writeJson('book.json', book);
  }

  async exists(relativePath: string): Promise<boolean> {
    try {
      await stat(this.resolve(relativePath));
      return true;
    } catch (error) {
      if (isMissingFile(error)) return false;
      throw error;
    }
  }

  resolve(relativePath: string): string {
    const target = path.resolve(this.directory, relativePath);
    if (target !== this.directory && !target.startsWith(`${this.directory}${path.sep}`)) {
      throw new Error(`Path escapes workspace: ${relativePath}`);
    }
    return target;
  }

  private async saveManifest(): Promise<void> {
    this.manifest.updatedAt = now();
    this.manifestWrite = this.manifestWrite
      .catch(() => undefined)
      .then(() => this.writeAtomic(MANIFEST, `${JSON.stringify(this.manifest, null, 2)}\n`))
      .then(() => undefined);
    await this.manifestWrite;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
