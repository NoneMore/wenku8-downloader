import path from 'node:path';
import type { Asset, Book, Chapter, ContentBlock, Volume } from '../book.js';

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function xmlDocument(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
${body}
`;
}

export function assetFilename(asset: Asset): string {
  return path.basename(asset.relativePath);
}

const XHTML_OPEN =
  '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">';

export function renderChapter(book: Book, chapter: Chapter): string {
  const assets = new Map(book.assets.map((asset) => [asset.id, asset]));
  const content = chapter.blocks.map((block) => renderBlock(block, assets)).join('\n');
  return xmlDocument(`${XHTML_OPEN}
<head><title>${escapeXml(chapter.title)}</title><link rel="stylesheet" type="text/css" href="../styles/book.css"/></head>
<body><section epub:type="chapter"><h1>${escapeXml(chapter.title)}</h1>${content}</section></body>
</html>`);
}

export function renderVolume(volume: Volume): string {
  return xmlDocument(`${XHTML_OPEN}
<head><title>${escapeXml(volume.title)}</title><link rel="stylesheet" type="text/css" href="../styles/book.css"/></head>
<body><section epub:type="part" class="volume"><h1>${escapeXml(volume.title)}</h1></section></body>
</html>`);
}

export function renderCover(book: Book): string | undefined {
  const cover = book.assets.find((asset) => asset.id === book.coverAssetId);
  if (!cover) return undefined;
  return xmlDocument(`${XHTML_OPEN}
<head><title>封面</title><link rel="stylesheet" type="text/css" href="styles/book.css"/></head>
<body class="cover"><section epub:type="cover"><img src="images/${escapeXml(assetFilename(cover))}" alt="${escapeXml(book.title)}"/></section></body>
</html>`);
}

export function renderNavigation(
  book: Book,
  chapterFiles: Map<Chapter, string>,
  volumeFiles: Map<Volume, string>,
): string {
  const cover = book.assets.some((asset) => asset.id === book.coverAssetId)
    ? '<li><a href="cover.xhtml">封面</a></li>'
    : '';
  const volumes = book.volumes
    .map((volume) => {
      const chapters = volume.chapters
        .map(
          (chapter) =>
            `<li><a href="${textHref(chapterFiles, chapter)}">${escapeXml(chapter.title)}</a></li>`,
        )
        .join('');
      return `<li><a href="${textHref(volumeFiles, volume)}">${escapeXml(volume.title)}</a>${chapters ? `<ol>${chapters}</ol>` : ''}</li>`;
    })
    .join('');
  return xmlDocument(`${XHTML_OPEN}
<head><title>目录</title></head><body><nav epub:type="toc" id="toc"><h1>目录</h1><ol>${cover}${volumes}</ol></nav></body>
</html>`);
}

function textHref<T extends { id: string }>(files: Map<T, string>, document: T): string {
  const filename = files.get(document);
  if (!filename) throw new Error(`EPUB 导航缺少文档：${document.id}`);
  return `text/${escapeXml(filename)}`;
}

function renderBlock(block: ContentBlock, assets: Map<string, Asset>): string {
  if (block.type === 'separator') return '<hr/>';
  if (block.type === 'image') {
    const asset = block.assetId ? assets.get(block.assetId) : undefined;
    if (!asset) return `<p class="missing-image">【${escapeXml(block.alt)}】</p>`;
    return `<figure><img src="../images/${escapeXml(assetFilename(asset))}" alt="${escapeXml(block.alt)}"/></figure>`;
  }
  if (block.type === 'heading') {
    const level = Math.min(6, Math.max(2, block.level ?? 2));
    return `<h${level}>${escapeXml(block.text)}</h${level}>`;
  }
  const className = block.type === 'note' ? ' class="note"' : '';
  return `<p${className}>${escapeXml(block.text)}</p>`;
}
