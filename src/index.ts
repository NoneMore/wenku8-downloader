export type {
  Asset,
  Book,
  BookSummary,
  Chapter,
  ContentBlock,
  ImageBlock,
  Volume,
} from './domain/book.js';
export { downloadBook } from './service/downloader.js';
export { EpubBuilder } from './epub/builder.js';
export { Wenku8Client } from './site/client.js';
export type { ProxyOptions } from './http/proxy.js';
export type { DownloadOptions, DownloadResult } from './service/downloader.js';
export {
  locateIllustrations,
  parseIllustrationMap,
  verifyIllustrationAssets,
  type IllustrationLocation,
  type IllustrationMap,
  type IllustrationReport,
} from './service/illustrations.js';
export {
  inspectIllustrations,
  inspectionExitCode,
  type IllustrationInspectionReport,
} from './service/illustration-inspection.js';
