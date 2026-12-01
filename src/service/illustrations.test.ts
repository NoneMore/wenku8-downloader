import { describe, expect, it } from 'vitest';
import type { Book, Chapter } from '../domain/book.js';
import { parseChapter, parsePackedChapter } from '../site/parser.js';
import {
  IllustrationMapError,
  detectIllustrationMarker,
  locateIllustrations,
  parseIllustrationMap,
  verifyIllustrationAssets,
  type IllustrationMap,
} from './illustrations.js';

const imageUrl = 'https://example.test/image.png';
const digest = 'a'.repeat(64);
const chapterStub = {
  id: 'test',
  index: 0,
  title: '合成章',
  sourceUrl: 'https://example.test/1.htm',
  blocks: [],
};

function fixture(): Book {
  return {
    id: 42,
    title: '合成书',
    author: '测试作者',
    language: 'zh-CN',
    description: '',
    sourceUrl: 'https://example.test/book/42',
    catalogueUrl: 'https://example.test/index',
    metadata: {},
    assets: [
      {
        id: 'image',
        sourceUrl: imageUrl,
        relativePath: 'image.png',
        mediaType: 'image/png',
        sha256: digest,
        bytes: 12,
        role: 'illustration',
      },
    ],
    volumes: [
      {
        id: 'v',
        index: 0,
        title: '卷',
        chapters: [
          {
            id: 'one',
            index: 0,
            title: '章一',
            sourceUrl: 'https://example.test/one',
            blocks: [
              { type: 'paragraph', text: '前文' },
              { type: 'paragraph', text: '第一章 插图001' },
              { type: 'paragraph', text: '中间' },
              { type: 'paragraph', text: '（插图002）' },
            ],
          },
          {
            id: 'two',
            index: 1,
            title: '章二',
            sourceUrl: 'https://example.test/two',
            blocks: [{ type: 'paragraph', text: '第二章 插图001' }],
          },
          {
            id: 'gallery',
            index: 2,
            title: '插图',
            sourceUrl: 'https://example.test/gallery',
            blocks: [
              { type: 'image', sourceUrl: imageUrl, assetId: 'image', alt: '插图' },
              { type: 'separator' },
              { type: 'image', sourceUrl: imageUrl, assetId: 'image', alt: '保留的另一位置' },
            ],
          },
        ],
      },
    ],
  };
}

function mapping(book: Book): IllustrationMap {
  const [first, second, gallery] = book.volumes[0]!.chapters as [Chapter, Chapter, Chapter];
  return {
    bookId: 42,
    entries: [first, second].map((chapter, index) => ({
      target: {
        chapterUrl: chapter.sourceUrl,
        blockIndex: index === 0 ? 1 : 0,
        marker: index === 0 ? '第一章 插图001' : '第二章 插图001',
      },
      image: {
        chapterUrl: gallery.sourceUrl,
        blockIndex: 0,
        sourceUrl: imageUrl,
        assetSha256: digest,
      },
    })),
  };
}

describe('illustration markers', () => {
  it.each([
    '（插图008）',
    '(插图008)',
    '第一章 插图001',
    '第12章　插图002',
    '插图001_fmt',
    '插图001_scan_fmt',
    '  （插图0008）\u3000',
  ])('recognizes an exact symbol and preserves its original text: %s', (text) => {
    expect(detectIllustrationMarker({ type: 'paragraph', text })).toEqual({
      kind: 'symbol',
      marker: text,
    });
    expect(detectIllustrationMarker({ type: 'heading', text })).toBeUndefined();
    expect(detectIllustrationMarker({ type: 'note', text })).toBeUndefined();
  });

  it.each([
    '插图001',
    '[插图001]',
    '（插圖001）',
    '（插图 001）',
    '（插图001)',
    '插图001_fmt.jpg',
    '插图pic4_0124_fmt',
    '见（插图001）',
    '第一章插图001',
    '第一章 插图001。',
    '第一章\t插图001',
  ])('leaves unsupported text alone: %s', (text) => {
    expect(detectIllustrationMarker({ type: 'paragraph', text })).toBeUndefined();
  });

  it.each(['jpg', 'JPEG', 'png', 'gif', 'webp', 'avif'])(
    'recovers the complete %s URL from an offline HTML paragraph',
    (extension) => {
      const sourceUrl = `https://example.test/p%20x.${extension}?size=large&v=%2f#page`;
      for (const text of [`[IMG]${sourceUrl}[/IMG]`, `  img]${sourceUrl}[/img]  `]) {
        const parsed = parseChapter(
          `<div id="content"><p>${text.replaceAll('&', '&amp;')}</p></div>`,
          chapterStub,
        );
        expect(detectIllustrationMarker(parsed.blocks[0]!)).toMatchObject({
          kind: 'url',
          sourceUrl,
        });
      }
    },
  );

  it.each([
    'https://example.test/a.jpg',
    '正文 [IMG]https://example.test/a.jpg[/IMG] 继续',
    '[IMG]file:///tmp/a.jpg[/IMG]',
    '[IMG]https://example.test/a.jpg[/IMG][IMG]https://example.test/b.jpg[/IMG]',
    '[IMG]https://example.test/a b.jpg[/IMG]',
    '[IMG]https://example.test/a.htm[/IMG]',
    'IMG]https://example.test/a.htm[/IMG]',
    '正文提到 [/IMG]',
    '[IMG]https://example.test/a.jpg',
  ])('never treats unsupported or mixed URL text as a marker: %s', (text) => {
    expect(detectIllustrationMarker({ type: 'paragraph', text })).toBeUndefined();
  });

  it('diagnoses split packed references without inventing their missing URL parameters', () => {
    const packed = parsePackedChapter('[IMG]https://example.test/a.jpg?size=large[/IMG]', chapterStub);
    expect(packed.blocks).toEqual([
      { type: 'paragraph', text: '[IMG]' },
      { type: 'image', sourceUrl: 'https://example.test/a.jpg', alt: '插图' },
      { type: 'paragraph', text: '?size=large[/IMG]' },
    ]);
    expect(packed.blocks.map(detectIllustrationMarker)).toEqual([
      { kind: 'fragment' },
      undefined,
      { kind: 'fragment' },
    ]);
  });
});

describe('illustration map validation', () => {
  it('parses a strict map and reports the first invalid field without echoing unknown keys', () => {
    const map = mapping(fixture());
    expect(parseIllustrationMap(JSON.parse(JSON.stringify(map)))).toEqual(map);

    const badHash = structuredClone(map);
    badHash.entries[0]!.image.assetSha256 = 'bad';
    try {
      parseIllustrationMap(badHash);
      expect.fail('Expected schema failure');
    } catch (error) {
      expect(error).toBeInstanceOf(IllustrationMapError);
      expect(error).toMatchObject({
        code: 'MAP_INVALID',
        entryIndex: 0,
      });
      expect(error).toHaveProperty(
        'message',
        expect.stringContaining('entries[0].image.assetSha256'),
      );
    }

    const withUnknownKey = { ...map, 'synthetic-secret-key': true };
    expect(() => parseIllustrationMap(withUnknownKey)).toThrow(/Unrecognized field/);
    expect(() => parseIllustrationMap(withUnknownKey)).not.toThrow(/synthetic-secret-key/);
  });

  it.each<[string, (map: IllustrationMap) => void]>([
    ['empty entries', (map) => void (map.entries = [])],
    ['negative index', (map) => void (map.entries[0]!.target.blockIndex = -1)],
    ['missing marker', (map) => void (map.entries[0]!.target.marker = '')],
  ])('rejects a map with %s', (_label, mutate) => {
    const map = mapping(fixture());
    mutate(map);
    expect(() => parseIllustrationMap(map)).toThrow(/插图映射校验失败/);
  });

  it.each<[string, (map: IllustrationMap) => void]>([
    ['version', (map) => Object.assign(map, { version: 1 })],
    ['evidence', (map) => Object.assign(map.entries[0]!, { evidence: { reference: 'legacy' } })],
  ])('no longer accepts the removed %s field', (_label, mutate) => {
    const map = mapping(fixture());
    mutate(map);
    expect(() => parseIllustrationMap(map)).toThrow(/Unrecognized field/);
  });
});

describe('locateIllustrations', () => {
  it('moves mapped images to chapter-local targets, retains unselected occurrences and prose', () => {
    const book = fixture();
    const before = structuredClone(book);
    const located = locateIllustrations(book, mapping(book));
    const chapters = located.book.volumes[0]!.chapters;
    expect(chapters[0]!.blocks.map((block) => block.type)).toEqual([
      'paragraph',
      'image',
      'paragraph',
      'paragraph',
    ]);
    expect(chapters[1]!.blocks[0]).toMatchObject({
      type: 'image',
      sourceUrl: imageUrl,
      assetId: 'image',
      alt: '插图',
    });
    expect(chapters[2]!.blocks).toEqual([
      book.volumes[0]!.chapters[2]!.blocks[1],
      book.volumes[0]!.chapters[2]!.blocks[2],
    ]);
    expect(located.book.assets).toHaveLength(1);
    expect(located.report).toEqual({
      restoredUrls: 0,
      appliedMappings: 2,
      unresolvedMarkers: [
        {
          volumeTitle: '卷',
          chapterTitle: '章一',
          chapterUrl: 'https://example.test/one',
          blockIndex: 3,
          marker: '（插图002）',
        },
      ],
      fragments: [],
    });
    expect(book).toEqual(before);
    expect(locateIllustrations(book, mapping(book))).toEqual(located);
  });

  it('drops only exhausted image-only chapters, retaining chapters with prose', () => {
    const book = fixture();
    const gallery = book.volumes[0]!.chapters[2]!;
    gallery.blocks.pop();
    let located = locateIllustrations(book, mapping(book));
    expect(located.book.volumes[0]!.chapters).toHaveLength(2);
    gallery.blocks.push({ type: 'paragraph', text: '图片说明' });
    located = locateIllustrations(book, mapping(book));
    expect(located.book.volumes[0]!.chapters[2]!.blocks).toEqual([
      { type: 'separator' },
      { type: 'paragraph', text: '图片说明' },
    ]);
  });

  it.each<[string, (book: Book, map: IllustrationMap) => void]>([
    ['book', (book, map) => void (map.bookId = book.id + 1)],
    ['target', (_book, map) => void (map.entries[1]!.target.blockIndex = 9)],
    ['duplicate', (_book, map) => map.entries.push(structuredClone(map.entries[0]!))],
    [
      'shifted chapter',
      (book) =>
        void book.volumes[0]!.chapters[0]!.blocks.unshift({ type: 'paragraph', text: '新增前文' }),
    ],
    ['source', (_book, map) => void (map.entries[1]!.image.sourceUrl += '?new')],
    [
      'cross-volume',
      (book) =>
        void book.volumes.push({
          id: 'other',
          index: 1,
          title: '另一卷',
          chapters: [book.volumes[0]!.chapters.pop()!],
        }),
    ],
    [
      'chapter-url',
      (book) =>
        void book.volumes[0]!.chapters.push(structuredClone(book.volumes[0]!.chapters[0]!)),
    ],
    [
      'unrecognized target text',
      (book, map) =>
        void Object.assign(map.entries[1]!.target, {
          blockIndex: 0,
          chapterUrl: book.volumes[0]!.chapters[0]!.sourceUrl,
          marker: '前文',
        }),
    ],
    ['whitespace', (_book, map) => void (map.entries[0]!.target.marker += ' ')],
  ])('rejects the entire invalid %s map without mutating its input', (_label, mutate) => {
    const book = fixture();
    const map = mapping(book);
    mutate(book, map);
    const before = structuredClone(book);
    expect(() => locateIllustrations(book, map)).toThrow(/插图映射校验失败/);
    expect(book).toEqual(before);
  });

  it.each(['missing', 'changed'])(
    'rejects %s mapped image payloads after assets are downloaded',
    (scenario) => {
      const book = fixture();
      const map = mapping(book);
      const located = locateIllustrations(book, map);
      if (scenario === 'missing') located.book.assets = [];
      else located.book.assets[0]!.sha256 = 'b'.repeat(64);
      expect(() => verifyIllustrationAssets(located.book, map)).toThrow(
        /IMAGE_CHANGED_OR_MISSING/,
      );
      expect(() => verifyIllustrationAssets(fixture(), map)).not.toThrow();
    },
  );

  it('restores URLs without requiring unique chapter URLs when no map is supplied', () => {
    const book = fixture();
    const [first, second] = book.volumes[0]!.chapters;
    first!.blocks.push({ type: 'paragraph', text: `[IMG]${imageUrl}?one[/IMG]` });
    second!.sourceUrl = first!.sourceUrl;
    second!.blocks.push({ type: 'paragraph', text: `[IMG]${imageUrl}?two[/IMG]` });
    const before = structuredClone(book);
    const located = locateIllustrations(book);
    expect(located.report.restoredUrls).toBe(2);
    expect(located.report.appliedMappings).toBe(0);
    expect(located.book.volumes[0]!.chapters[0]!.blocks.at(-1)).toMatchObject({
      type: 'image',
      sourceUrl: `${imageUrl}?one`,
    });
    expect(located.book.volumes[0]!.chapters[1]!.blocks.at(-1)).toMatchObject({
      type: 'image',
      sourceUrl: `${imageUrl}?two`,
    });
    expect(book).toEqual(before);
  });

  it('reports symbols and fragments without removing gallery duplicates or inventing images', () => {
    const book = fixture();
    const first = book.volumes[0]!.chapters[0]!;
    first.blocks.push(
      { type: 'paragraph', text: `[IMG]${imageUrl}?x=%2f[/IMG]` },
      { type: 'image', sourceUrl: null, alt: '图片' },
      { type: 'paragraph', text: '[IMG]' },
    );
    const located = locateIllustrations(book);
    expect(located.book.volumes[0]!.chapters[0]!.blocks.at(-3)).toEqual({
      type: 'image',
      sourceUrl: `${imageUrl}?x=%2f`,
      alt: '插图',
    });
    expect(located.report).toMatchObject({
      restoredUrls: 1,
      appliedMappings: 0,
      fragments: [
        {
          volumeTitle: '卷',
          chapterTitle: '章一',
          chapterUrl: 'https://example.test/one',
          blockIndex: 6,
        },
      ],
    });
    expect(located.report.unresolvedMarkers).toHaveLength(3);
    expect(located.book.volumes[0]!.chapters[2]).toEqual(book.volumes[0]!.chapters[2]);
  });

  it('leaves every symbol marker in place when no map is supplied', () => {
    const book = fixture();
    const located = locateIllustrations(book);
    expect(located.book).toBe(book);
    expect(located.report.unresolvedMarkers.map((item) => item.marker)).toEqual([
      '第一章 插图001',
      '（插图002）',
      '第二章 插图001',
    ]);
  });
});
