import os from 'node:os';
import path from 'node:path';

const APP_NAME = 'wenku8';
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function safeFilename(value: string, fallback = 'untitled'): string {
  const normalized = value
    .normalize('NFKC')
    .split('')
    .map((character) => (character.charCodeAt(0) < 32 ? '_' : character))
    .join('')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const safe = normalized && !WINDOWS_RESERVED.test(normalized) ? normalized : fallback;
  return safe.slice(0, 120);
}

export function outputEpubPath(outputDirectory: string, title: string): string {
  return path.resolve(outputDirectory, `${safeFilename(title, 'book')}.epub`);
}

export interface UserDirectoryOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
}

export function userConfigDirectory(options: UserDirectoryOptions = {}): string {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', APP_NAME);
  if (platform === 'win32') {
    return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), APP_NAME);
  }
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), APP_NAME);
}

export function userDownloadsDirectory(options: UserDirectoryOptions = {}): string {
  return path.join(userConfigDirectory(options), 'downloads');
}

export function userWorkspaceDirectory(options: UserDirectoryOptions = {}): string {
  return path.join(userConfigDirectory(options), 'workspace');
}
