import { Command } from 'commander';
import { validateProxy, type ProxyOptions } from '../http/proxy.js';

const VERSION = '5.1.0';

let proxySpecified = false;
let directSpecified = false;

export const program = new Command();

program
  .name('wenku8')
  .description('可恢复、图片完整性优先的轻小说 EPUB 下载器')
  .version(VERSION)
  .configureHelp({ showGlobalOptions: true })
  .option('--proxy <url>', '强制使用无需认证的 HTTP 代理，忽略代理环境变量和 NO_PROXY')
  .option('--no-proxy', '强制全部直连，忽略代理环境变量')
  .on('option:proxy', () => {
    proxySpecified = true;
  })
  .on('option:no-proxy', () => {
    directSpecified = true;
  })
  .hook('preAction', () => {
    if (proxySpecified && directSpecified) throw new Error('--proxy 与 --no-proxy 不能同时使用');
    const proxy = networkOptions().proxy;
    if (typeof proxy === 'string') validateProxy(proxy);
  });

export function networkOptions(): ProxyOptions {
  const { proxy } = program.opts<ProxyOptions>();
  return proxy === undefined ? {} : { proxy };
}
