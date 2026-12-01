import PQueue from 'p-queue';
import { CookieJar } from 'tough-cookie';
import { Agent, ProxyAgent } from 'undici';
import {
  CloudflareChallengeError,
  HttpStatusError,
  NonRetryableHttpError,
} from '../domain/errors.js';
import { resolveProxy, validateProxy, type ProxyOptions } from './proxy.js';

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 10;
const MAX_RETRY_DELAY_MS = 10_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface HttpClientOptions extends ProxyOptions {
  concurrency?: number;
  timeoutMs?: number;
  retries?: number;
  minDelayMs?: number;
  requestsPerSecond?: number;
  rateLimitCooldownMs?: number;
  cookieJar?: CookieJar;
  userAgent?: string;
  onCookiesChanged?: (changes: readonly CookieUpdate[]) => Promise<void>;
  onRetry?: (event: HttpRetryEvent) => void;
}

export interface CookieUpdate {
  url: string;
  cookie: string;
}

export interface HttpRetryEvent {
  url: string;
  /** 1-based number of the attempt that failed. */
  attempt: number;
  /** Automatic attempts that are still available. */
  remaining: number;
  error: Error;
  status?: number;
}

export interface HttpClientStats {
  /** HTTP exchanges, including every redirect hop and retry. */
  requests: number;
  automaticRetries: number;
  http429Responses: number;
  cloudflareChallenges: number;
  statusCodes: Record<string, number>;
}

interface RequestOptions {
  method?: 'POST';
  body?: string;
}

export interface HttpExchange {
  data: Uint8Array;
  response: Response;
}

export class HttpClient {
  private readonly queue: PQueue;
  readonly cookieJar: CookieJar;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly minDelayMs: number;
  private readonly rateLimitCooldownMs: number;
  private readonly rateLimitUntil = new Map<string, number>();
  private readonly proxy: string | false | undefined;
  private readonly headers: Headers;
  private readonly userAgent: string;
  private readonly onCookiesChanged:
    | ((changes: readonly CookieUpdate[]) => Promise<void>)
    | undefined;
  private readonly onRetry: ((event: HttpRetryEvent) => void) | undefined;
  private readonly requestStats: HttpClientStats = {
    requests: 0,
    automaticRetries: 0,
    http429Responses: 0,
    cloudflareChallenges: 0,
    statusCodes: {},
  };

  constructor(options: HttpClientOptions = {}) {
    this.proxy = typeof options.proxy === 'string' ? validateProxy(options.proxy) : options.proxy;
    this.queue = new PQueue({
      concurrency: options.concurrency ?? 3,
      intervalCap: options.requestsPerSecond ?? 1,
      interval: 1000,
      strict: true,
    });
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.retries = options.retries ?? 4;
    this.minDelayMs = options.minDelayMs ?? 800;
    this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? 15_000;
    this.onRetry = options.onRetry;
    this.onCookiesChanged = options.onCookiesChanged;
    this.cookieJar = options.cookieJar ?? new CookieJar();
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.headers = new Headers({
      accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'cache-control': 'no-cache',
      pragma: 'no-cache',
      'upgrade-insecure-requests': '1',
      'user-agent': this.userAgent,
    });
  }

  async bytes(url: string, signal?: AbortSignal): Promise<HttpExchange> {
    return this.request(url, undefined, signal);
  }

  async text(url: string, encoding = 'gb18030', signal?: AbortSignal): Promise<string> {
    const { data } = await this.bytes(url, signal);
    return new TextDecoder(encoding).decode(data);
  }

  async postForm(url: string, body: string, signal?: AbortSignal): Promise<string> {
    const { data } = await this.request(url, { method: 'POST', body }, signal);
    return new TextDecoder('gb18030').decode(data);
  }

  getUserAgent(): string {
    return this.userAgent;
  }

  stats(): HttpClientStats {
    return { ...this.requestStats, statusCodes: { ...this.requestStats.statusCodes } };
  }

  /**
   * Retries HTTP GET exchanges. A POST carries credentials and is submitted
   * exactly once: neither network retries nor redirect replay are allowed.
   */
  private async request(
    url: string,
    init: RequestOptions | undefined,
    signal?: AbortSignal,
  ): Promise<HttpExchange> {
    const maxAttempts = init?.method ? 1 : this.retries + 1;
    for (let attempt = 1; ; attempt += 1) {
      signal?.throwIfAborted();
      try {
        return await this.exchange(url, init, signal);
      } catch (error) {
        if (attempt >= maxAttempts || signal?.aborted || !isRetryable(error)) throw error;
        this.requestStats.automaticRetries += 1;
        this.onRetry?.({
          url,
          attempt,
          remaining: maxAttempts - attempt,
          error: error instanceof Error ? error : new Error(String(error)),
          ...(error instanceof HttpStatusError ? { status: error.status } : {}),
        });
        // A 429 already scheduled an origin cooldown; waiting for both would
        // sleep twice. The longer of the two delays is enough.
        await delay(
          Math.max(retryDelay(this.minDelayMs, attempt), this.cooldownRemaining(url)),
          signal,
        );
      }
    }
  }

  /** One user-visible request: every redirect hop is queued and rate limited. */
  private async exchange(
    initialUrl: string,
    init: RequestOptions | undefined,
    signal?: AbortSignal,
  ): Promise<HttpExchange> {
    const initialOrigin = new URL(initialUrl).origin;
    let url = initialUrl;
    let current = init;
    for (let redirects = 0; ; redirects += 1) {
      const output = await this.hop(url, current, signal);
      const status = output.response.status;
      this.recordStatus(status);

      if (REDIRECT_STATUSES.has(status)) {
        if (redirects >= MAX_REDIRECTS) throw new Error('站点重定向次数过多');
        const target = redirectTarget(url, output.response.headers.get('location'));
        await this.assertSafeRedirect(url, target, initialOrigin, init, current, status);
        // 303 and classic 301/302 turn a submitted form into a plain GET.
        if (status === 303 || ((status === 301 || status === 302) && current?.method)) {
          current = undefined;
        }
        url = target.href;
        continue;
      }
      if (output.response.headers.get('cf-mitigated') === 'challenge') {
        this.requestStats.cloudflareChallenges += 1;
        throw new CloudflareChallengeError(url);
      }
      if (status < 200 || status >= 300) {
        if (status === 407) {
          throw new NonRetryableHttpError('代理要求认证（HTTP 407），请使用无需认证的代理');
        }
        if (status === 429) {
          this.requestStats.http429Responses += 1;
          this.applyRateLimitCooldown(
            url,
            retryAfterMs(output.response.headers.get('retry-after')),
          );
        }
        throw new HttpStatusError(url, status);
      }
      return output;
    }
  }

  private async hop(
    url: string,
    init: RequestOptions | undefined,
    signal?: AbortSignal,
  ): Promise<HttpExchange> {
    const output = await this.queue.add(
      async () => {
        signal?.throwIfAborted();
        await this.waitForCooldown(url, signal);
        return this.send(url, init, signal);
      },
      // Drop queued requests immediately instead of draining them one by one.
      { signal },
    );
    const changes = await this.applyResponseCookies(url, output.response);
    if (changes.length > 0) await this.onCookiesChanged?.(changes);
    return output;
  }

  private async send(
    url: string,
    init: RequestOptions | undefined,
    signal?: AbortSignal,
  ): Promise<HttpExchange> {
    const cookie = await this.cookieJar.getCookieString(url);
    const headers = new Headers(this.headers);
    if (cookie) headers.set('cookie', cookie);
    if (init?.method) headers.set('content-type', 'application/x-www-form-urlencoded');

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const guard = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const proxy = resolveProxy(url, this.proxy);
    const dispatcher = proxy
      ? new ProxyAgent({ uri: proxy, proxyTunnel: false, connectTimeout: this.timeoutMs })
      : proxy === false
        ? // An explicit direct agent defeats Node's opt-in environment proxy.
          new Agent()
        : undefined;
    this.requestStats.requests += 1;
    try {
      const response = await fetch(url, {
        ...init,
        headers,
        redirect: 'manual',
        signal: guard,
        ...(dispatcher ? { dispatcher } : {}),
      });
      return { data: new Uint8Array(await response.arrayBuffer()), response };
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      if (proxy) {
        throw new NonRetryableHttpError(
          timeout.aborted
            ? '代理请求超时，请检查代理连接'
            : '代理请求失败，请检查代理连接、认证设置及目标证书',
        );
      }
      throw error;
    } finally {
      await dispatcher?.destroy();
    }
  }

  private async applyResponseCookies(url: string, response: Response): Promise<CookieUpdate[]> {
    const updates: CookieUpdate[] = [];
    for (const cookie of response.headers.getSetCookie()) {
      if (await this.cookieJar.setCookie(cookie, url, { ignoreError: true })) {
        updates.push({ url, cookie });
      }
    }
    return updates;
  }

  /**
   * Refuse redirects that would downgrade to plaintext or carry credentials to
   * a host outside the verified HTTPS site. Checked before the next hop runs.
   */
  private async assertSafeRedirect(
    currentUrl: string,
    target: URL,
    initialOrigin: string,
    init: RequestOptions | undefined,
    current: RequestOptions | undefined,
    status: number,
  ): Promise<void> {
    if (
      new URL(currentUrl).protocol === 'https:' &&
      target.protocol === 'http:' &&
      (init?.method || (await this.cookieJar.getCookieString(target.href)))
    ) {
      throw new Error('拒绝 HTTPS 到 HTTP 的降级重定向');
    }
    if (init?.method) {
      if (target.origin !== initialOrigin || target.protocol !== 'https:') {
        throw new Error('登录重定向目标不受信任，已停止发送认证信息');
      }
      if (current?.method && (status === 307 || status === 308)) {
        throw new Error('登录重定向要求重新提交凭证，已停止自动提交');
      }
    }
  }

  private recordStatus(status: number): void {
    const key = String(status);
    this.requestStats.statusCodes[key] = (this.requestStats.statusCodes[key] ?? 0) + 1;
  }

  private applyRateLimitCooldown(url: string, retryAfterMs?: number): void {
    const origin = new URL(url).origin;
    const until = Date.now() + (retryAfterMs ?? this.rateLimitCooldownMs) + jitter(500);
    this.rateLimitUntil.set(origin, Math.max(this.rateLimitUntil.get(origin) ?? 0, until));
  }

  private cooldownRemaining(url: string): number {
    return Math.max(0, (this.rateLimitUntil.get(new URL(url).origin) ?? 0) - Date.now());
  }

  private async waitForCooldown(url: string, signal?: AbortSignal): Promise<void> {
    const remaining = this.cooldownRemaining(url);
    if (remaining > 0) await delay(remaining, signal);
  }
}

function isRetryable(error: unknown): boolean {
  if (error instanceof HttpStatusError) return isRetryableStatus(error.status);
  // Only transport failures are transient. Cookie persistence, redirect policy
  // and authentication errors must fail immediately.
  return (
    error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')
  );
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function redirectTarget(currentUrl: string, location: string | null): URL {
  if (!location) throw new Error('站点重定向缺少目标地址');
  const target = new URL(location, currentUrl);
  if (!['https:', 'http:'].includes(target.protocol)) throw new Error('不支持的重定向');
  return target;
}

function retryDelay(minDelayMs: number, attempt: number): number {
  const exponential = Math.min(minDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
  return Math.min(MAX_RETRY_DELAY_MS, Math.round(exponential * (1 + Math.random())));
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now());
  return undefined;
}

function jitter(maxMs: number): number {
  return Math.floor(Math.random() * maxMs);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('请求已取消');
}
