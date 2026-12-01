import { z } from 'zod';
import type { Book, Chapter, ContentBlock, ImageBlock, Volume } from '../domain/book.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const coordinate = z.strictObject({
  chapterUrl: z.url(),
  blockIndex: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

const illustrationMapSchema = z.strictObject({
  bookId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  entries: z
    .array(
      z.strictObject({
        target: coordinate.extend({ marker: z.string().min(1) }),
        image: coordinate.extend({ sourceUrl: z.url(), assetSha256: digest }),
      }),
    )
    .min(1),
});

export type IllustrationMap = z.infer<typeof illustrationMapSchema>;

export class IllustrationMapError extends Error {
  constructor(
    readonly code: string,
    readonly entryIndex?: number,
    detail?: string,
  ) {
    super(
      `插图映射校验失败：${code}${entryIndex === undefined ? '' : `（第 ${entryIndex + 1} 条）`}${detail === undefined ? '' : `：${detail}`}`,
    );
    this.name = 'IllustrationMapError';
  }
}

export function parseIllustrationMap(value: unknown): IllustrationMap {
  const parsed = illustrationMapSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const entryIndex =
    issue?.path[0] === 'entries' && typeof issue.path[1] === 'number' ? issue.path[1] : undefined;
  const path = (issue?.path ?? [])
    .map((segment, index) =>
      typeof segment === 'number' ? `[${segment}]` : `${index ? '.' : ''}${String(segment)}`,
    )
    .join('');
  const message = issue?.code === 'unrecognized_keys' ? 'Unrecognized field' : issue?.message;
  throw new IllustrationMapError(
    'MAP_INVALID',
    entryIndex,
    path ? `${path}: ${message ?? 'Invalid value'}` : message,
  );
}

export type IllustrationMarker =
  | { kind: 'symbol'; marker: string }
  | { kind: 'url'; marker: string; sourceUrl: string }
  | { kind: 'fragment' };

export function detectIllustrationMarker(block: ContentBlock): IllustrationMarker | undefined {
  if (block.type !== 'paragraph') return;
  const text = block.text.trim();
  const urlMatch = /^(?:\[IMG\]|IMG\])([^\s]+)\[\/IMG\]$/i.exec(text);
  if (urlMatch) {
    const sourceUrl = urlMatch[1]!;
    try {
      const url = new URL(sourceUrl);
      if (
        /^https?:$/.test(url.protocol) &&
        !/\[\/?IMG\]/i.test(sourceUrl) &&
        /\.(?:jpe?g|png|gif|webp|avif)$/i.test(url.pathname)
      ) {
        return { kind: 'url', marker: block.text, sourceUrl };
      }
    } catch {
      // An invalid URL stays in the source paragraph.
    }
  }
  if (
    /^(?:（插图[0-9]+）|\(插图[0-9]+\)|第[0-9一二三四五六七八九十百千零〇两]+章[ \u3000]+插图[0-9]+|插图[0-9]+(?:_[A-Za-z0-9]+)+)$/.test(
      text,
    )
  ) {
    return { kind: 'symbol', marker: block.text };
  }
  if (/^(?:\[IMG\]|IMG\]|(?:[?#]\S*)?\[\/IMG\])$/i.test(text)) {
    return { kind: 'fragment' };
  }
}

export interface IllustrationLocation {
  volumeTitle: string;
  chapterTitle: string;
  chapterUrl: string;
  blockIndex: number;
}

export interface IllustrationReport {
  restoredUrls: number;
  appliedMappings: number;
  unresolvedMarkers: Array<IllustrationLocation & { marker: string }>;
  fragments: IllustrationLocation[];
}

export interface LocatedIllustrations {
  book: Book;
  report: IllustrationReport;
}

interface MovePlan {
  targets: Map<Chapter, Map<number, ImageBlock>>;
  removals: Map<Chapter, Set<number>>;
}

/**
 * Restore URL markers and, when a map is supplied, move mapped images into
 * their symbol-marker positions. Image payloads are verified separately once
 * the assets have been downloaded.
 */
export function locateIllustrations(book: Book, map?: IllustrationMap): LocatedIllustrations {
  const plan = map ? planMoves(book, map) : undefined;
  const report: IllustrationReport = {
    restoredUrls: 0,
    appliedMappings: map?.entries.length ?? 0,
    unresolvedMarkers: [],
    fragments: [],
  };
  const volumes: Volume[] = [];
  let bookChanged = false;
  for (const volume of book.volumes) {
    let volumeChanged = false;
    const chapters: Chapter[] = [];
    for (const chapter of volume.chapters) {
      const targets = plan?.targets.get(chapter);
      const removals = plan?.removals.get(chapter);
      const blocks: ContentBlock[] = [];
      let chapterChanged = false;
      for (const [blockIndex, block] of chapter.blocks.entries()) {
        if (removals?.has(blockIndex)) {
          chapterChanged = true;
          continue;
        }
        const replacement = targets?.get(blockIndex);
        if (replacement) {
          chapterChanged = true;
          blocks.push(replacement);
          continue;
        }
        const marker = detectIllustrationMarker(block);
        if (marker?.kind === 'url') {
          chapterChanged = true;
          report.restoredUrls += 1;
          // One paragraph becomes one image, so map coordinates stay stable.
          blocks.push({ type: 'image', sourceUrl: marker.sourceUrl, alt: '插图' });
          continue;
        }
        if (marker) {
          const location: IllustrationLocation = {
            volumeTitle: volume.title,
            chapterTitle: chapter.title,
            chapterUrl: chapter.sourceUrl,
            blockIndex,
          };
          if (marker.kind === 'symbol') {
            report.unresolvedMarkers.push({ ...location, marker: marker.marker });
          } else {
            report.fragments.push(location);
          }
        }
        blocks.push(block);
      }
      if (!chapterChanged) {
        chapters.push(chapter);
        continue;
      }
      volumeChanged = true;
      // A chapter that only held moved images and separators is now empty navigation.
      if (blocks.some((block) => block.type !== 'separator')) {
        chapters.push({ ...chapter, blocks });
      }
    }
    if (volumeChanged) {
      bookChanged = true;
      volumes.push({ ...volume, chapters });
    } else {
      volumes.push(volume);
    }
  }
  return { book: bookChanged ? { ...book, volumes } : book, report };
}

/**
 * Confirm that every mapped image was downloaded with the payload recorded in
 * the map. Called after assets have been acquired and linked to image blocks.
 */
export function verifyIllustrationAssets(book: Book, map: IllustrationMap): void {
  const assets = new Map(book.assets.map((asset) => [asset.sourceUrl, asset]));
  for (const [entryIndex, entry] of map.entries.entries()) {
    if (assets.get(entry.image.sourceUrl)?.sha256 !== entry.image.assetSha256) {
      throw new IllustrationMapError('IMAGE_CHANGED_OR_MISSING', entryIndex);
    }
  }
}

function planMoves(book: Book, map: IllustrationMap): MovePlan {
  if (map.bookId !== book.id) throw new IllustrationMapError('BOOK_ID_MISMATCH');
  const chapters = new Map<string, { chapter: Chapter; volume: Volume }>();
  for (const volume of book.volumes) {
    for (const chapter of volume.chapters) {
      if (chapters.has(chapter.sourceUrl)) {
        throw new IllustrationMapError('CHAPTER_URL_AMBIGUOUS');
      }
      chapters.set(chapter.sourceUrl, { chapter, volume });
    }
  }
  const plan: MovePlan = { targets: new Map(), removals: new Map() };
  for (const [entryIndex, entry] of map.entries.entries()) {
    const fail = (code: string): never => {
      throw new IllustrationMapError(code, entryIndex);
    };
    const target = chapters.get(entry.target.chapterUrl) ?? fail('TARGET_CHAPTER_MISSING');
    const image = chapters.get(entry.image.chapterUrl) ?? fail('IMAGE_CHAPTER_MISSING');
    if (target.volume !== image.volume) fail('CROSS_VOLUME');
    const targets = plan.targets.get(target.chapter) ?? new Map<number, ImageBlock>();
    if (targets.has(entry.target.blockIndex)) fail('DUPLICATE_TARGET');
    const targetBlock = target.chapter.blocks[entry.target.blockIndex];
    if (
      targetBlock?.type !== 'paragraph' ||
      targetBlock.text !== entry.target.marker ||
      detectIllustrationMarker(targetBlock)?.kind !== 'symbol'
    ) {
      throw new IllustrationMapError('TARGET_MISMATCH', entryIndex);
    }
    const imageBlock = image.chapter.blocks[entry.image.blockIndex];
    if (imageBlock?.type !== 'image' || imageBlock.sourceUrl !== entry.image.sourceUrl) {
      throw new IllustrationMapError('IMAGE_MISMATCH', entryIndex);
    }
    targets.set(entry.target.blockIndex, { ...imageBlock });
    plan.targets.set(target.chapter, targets);
    const removals = plan.removals.get(image.chapter) ?? new Set<number>();
    removals.add(entry.image.blockIndex);
    plan.removals.set(image.chapter, removals);
  }
  return plan;
}
