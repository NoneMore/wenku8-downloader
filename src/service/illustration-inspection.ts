import { readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import type { Chapter } from '../domain/book.js';
import { sha256 } from '../domain/ids.js';
import { parseCatalogue } from '../site/parser.js';
import { chapterSchema } from '../storage/schema.js';
import { isMissingFile, readManifest } from '../storage/workspace.js';
import { detectIllustrationMarker, type IllustrationLocation } from './illustrations.js';

export type InspectionCode =
  | 'WORKSPACE_MISSING'
  | 'MANIFEST_INVALID'
  | 'CATALOGUE_INVALID'
  | 'BOOK_ID_MISMATCH'
  | 'CHAPTER_URL_AMBIGUOUS'
  | 'CHAPTER_INCOMPLETE'
  | 'CHAPTER_MISSING'
  | 'CHAPTER_INVALID'
  | 'IMAGE_SOURCE_MISSING'
  | 'IMAGE_FILE_MISSING'
  | 'IMAGE_FILE_INVALID'
  | 'LEGACY_URL_FRAGMENT';

type ChapterLocation = Omit<IllustrationLocation, 'blockIndex'>;

export interface InspectionDiagnostic extends Partial<IllustrationLocation> {
  code: InspectionCode;
}

export interface InspectedMarker extends IllustrationLocation {
  kind: 'symbol' | 'url';
  marker: string;
  sourceUrl?: string;
}

export interface InspectedImage extends IllustrationLocation {
  sourceUrl: string | null;
  relativePath: string | null;
  assetSha256: string | null;
}

export interface IllustrationInspectionReport {
  bookId: number;
  status: 'complete' | 'partial' | 'error';
  counts: {
    chaptersExpected: number | null;
    chaptersInspected: number;
  };
  markers: InspectedMarker[];
  images: InspectedImage[];
  diagnostics: InspectionDiagnostic[];
}

interface ImageInspection {
  relativePath: string | null;
  assetSha256: string | null;
  code?: InspectionCode;
}

/**
 * Inspect the cached source chapters and downloaded images of a workspace
 * without changing anything: no network, no manifest writes, no source edits.
 */
export async function inspectIllustrations(
  bookId: number,
  workDirectory: string,
): Promise<IllustrationInspectionReport> {
  const directory = path.resolve(workDirectory, String(bookId));
  const report: IllustrationInspectionReport = {
    bookId,
    status: 'complete',
    counts: { chaptersExpected: null, chaptersInspected: 0 },
    markers: [],
    images: [],
    diagnostics: [],
  };
  const fatal = (code: InspectionCode): IllustrationInspectionReport => {
    report.status = 'error';
    report.diagnostics.push({ code });
    return report;
  };
  let manifest;
  try {
    manifest = await readManifest(directory);
  } catch (error) {
    return fatal(isMissingFile(error) ? 'WORKSPACE_MISSING' : 'MANIFEST_INVALID');
  }
  if (manifest.bookId !== bookId) return fatal('BOOK_ID_MISMATCH');
  let volumes;
  try {
    const catalogue = manifest.resources.catalogue;
    if (
      catalogue?.state !== 'complete' ||
      !catalogue.sourceUrl ||
      !/^https?:$/.test(new URL(catalogue.sourceUrl).protocol)
    ) {
      return fatal('CATALOGUE_INVALID');
    }
    volumes = parseCatalogue(
      await readFile(path.join(directory, 'raw', 'catalogue.html'), 'utf8'),
      catalogue.sourceUrl,
    );
  } catch {
    return fatal('CATALOGUE_INVALID');
  }
  const allChapters = volumes.flatMap((volume) => volume.chapters);
  report.counts.chaptersExpected = allChapters.length;
  if (new Set(allChapters.map((chapter) => chapter.sourceUrl)).size !== allChapters.length) {
    return fatal('CHAPTER_URL_AMBIGUOUS');
  }

  const resourcePaths = new Map<string, string>();
  for (const resource of Object.values(manifest.resources)) {
    if (
      (resource.kind === 'image' || resource.kind === 'cover') &&
      resource.sourceUrl &&
      resource.relativePath
    ) {
      resourcePaths.set(resource.sourceUrl, resource.relativePath);
    }
  }
  const inspectedImages = new Map<string, Promise<ImageInspection>>();
  const inspectImage = (sourceUrl: string): Promise<ImageInspection> => {
    const existing = inspectedImages.get(sourceUrl);
    if (existing) return existing;
    const inspection = (async (): Promise<ImageInspection> => {
      const relative = resourcePaths.get(sourceUrl);
      if (!relative) return { relativePath: null, assetSha256: null, code: 'IMAGE_FILE_MISSING' };
      const target = resolveInside(directory, relative);
      if (!target) return { relativePath: null, assetSha256: null, code: 'IMAGE_FILE_INVALID' };
      const relativePath = path.relative(directory, target).split(path.sep).join('/');
      try {
        const data = await readFile(target);
        const metadata = await sharp(data, { animated: true, failOn: 'error' }).metadata();
        if (
          !metadata.width ||
          !metadata.height ||
          !['jpeg', 'png', 'gif'].includes(metadata.format ?? '')
        ) {
          throw new Error('Invalid normalized image');
        }
        // Map sources must be decodable, so verify the payload, not just its metadata.
        await sharp(data, { animated: true, failOn: 'error' }).stats();
        return { relativePath, assetSha256: sha256(data) };
      } catch (error) {
        return {
          relativePath,
          assetSha256: null,
          code: isMissingFile(error) ? 'IMAGE_FILE_MISSING' : 'IMAGE_FILE_INVALID',
        };
      }
    })();
    inspectedImages.set(sourceUrl, inspection);
    return inspection;
  };

  for (const volume of volumes) {
    for (const expected of volume.chapters) {
      const location: ChapterLocation = {
        volumeTitle: volume.title,
        chapterTitle: expected.title,
        chapterUrl: expected.sourceUrl,
      };
      const record = manifest.resources[`chapter:${expected.id}`];
      if (record?.state !== 'complete') {
        report.diagnostics.push({ code: 'CHAPTER_INCOMPLETE', ...location });
        continue;
      }
      let chapter: Chapter;
      try {
        chapter = chapterSchema.parse(
          JSON.parse(
            await readFile(path.join(directory, 'chapters', `${expected.id}.json`), 'utf8'),
          ) as unknown,
        );
        if (chapter.id !== expected.id || chapter.sourceUrl !== expected.sourceUrl) {
          throw new Error('Chapter identity mismatch');
        }
      } catch (error) {
        report.diagnostics.push({
          code: isMissingFile(error) ? 'CHAPTER_MISSING' : 'CHAPTER_INVALID',
          ...location,
        });
        continue;
      }
      report.counts.chaptersInspected += 1;
      for (const [blockIndex, block] of chapter.blocks.entries()) {
        const position = { ...location, blockIndex };
        const marker = detectIllustrationMarker(block);
        if (marker?.kind === 'fragment') {
          report.diagnostics.push({ code: 'LEGACY_URL_FRAGMENT', ...position });
        } else if (marker) {
          report.markers.push({
            ...position,
            kind: marker.kind,
            marker: marker.marker,
            ...(marker.kind === 'url' ? { sourceUrl: marker.sourceUrl } : {}),
          });
        }
        if (block.type !== 'image') continue;
        if (!block.sourceUrl) {
          report.images.push({
            ...position,
            sourceUrl: null,
            relativePath: null,
            assetSha256: null,
          });
          report.diagnostics.push({ code: 'IMAGE_SOURCE_MISSING', ...position });
          continue;
        }
        const inspection = await inspectImage(block.sourceUrl);
        report.images.push({
          ...position,
          sourceUrl: block.sourceUrl,
          relativePath: inspection.relativePath,
          assetSha256: inspection.assetSha256,
        });
        if (inspection.code) {
          report.diagnostics.push({ code: inspection.code, ...position });
        }
      }
    }
  }
  if (report.diagnostics.length > 0) report.status = 'partial';
  return report;
}

export function inspectionExitCode(report: IllustrationInspectionReport): number {
  return report.status === 'complete' ? 0 : report.status === 'partial' ? 2 : 1;
}

/** Resolve a manifest-relative path, rejecting anything outside the workspace. */
function resolveInside(directory: string, relative: string): string | undefined {
  const target = path.resolve(directory, relative);
  const relativePath = path.relative(directory, target);
  if (relativePath === '') return target;
  if (path.isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${path.sep}`)) {
    return undefined;
  }
  return target;
}
