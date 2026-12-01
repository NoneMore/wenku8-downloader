import { BlockList, isIP } from 'node:net';
import { getProxyForUrl } from 'proxy-from-env';
import { NonRetryableHttpError } from '../domain/errors.js';

export interface ProxyOptions {
  /** Omit to inherit the environment; false forces direct connections. */
  proxy?: string | false;
}

export function validateProxy(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new NonRetryableHttpError('代理地址无效，需要 http://host:port');
  }
  if (url.protocol !== 'http:' || url.username || url.password || value.includes('@')) {
    throw new NonRetryableHttpError('仅支持无需认证的 http:// 代理');
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new NonRetryableHttpError('代理地址仅可包含主机和端口');
  }
  return url.origin;
}

export function resolveProxy(target: string, proxy?: string | false): string | false | undefined {
  if (proxy === false) return false;
  if (proxy !== undefined) return validateProxy(proxy);
  const selected = getProxyForUrl(target);
  if (!selected) return undefined;
  // proxy-from-env has no CIDR support. Honor valid IP exclusions instead of
  // sending an explicitly excluded IP to a proxy; unrelated entries never fail requests.
  return isCidrExcluded(target) ? false : validateProxy(selected);
}

function isCidrExcluded(target: string): boolean {
  const host = new URL(target).hostname.replace(/^\[|\]$/g, '');
  const hostFamily = isIP(host);
  if (!hostFamily) return false;
  const excluded = new BlockList();
  for (const entry of (process.env.no_proxy || process.env.NO_PROXY || '').split(/[,\s]+/)) {
    const [, network, prefix] = /^(.+)\/(\d+)$/.exec(entry) ?? [];
    const networkFamily = network ? isIP(network) : 0;
    if (!network || !networkFamily) continue;
    try {
      excluded.addSubnet(network, Number(prefix), networkFamily === 6 ? 'ipv6' : 'ipv4');
    } catch {
      /* Ignore unsupported entries, like native proxy resolvers. */
    }
  }
  return excluded.check(host, hostFamily === 6 ? 'ipv6' : 'ipv4');
}
