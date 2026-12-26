import type { HttpOptions } from '@google/genai';
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';

/**
 * Node's own fetch ignores HTTPS_PROXY, so on a network that requires a proxy it cannot connect.
 * Returns a fetch that follows the proxy variables, or undefined when none is set.
 */
export function proxyFetch(): HttpOptions['fetch'] {
  if (!process.env.HTTPS_PROXY && !process.env.https_proxy) return undefined;
  const dispatcher = new EnvHttpProxyAgent();
  // The same API as Node's fetch, but TypeScript sees two unrelated sets of types.
  return ((url: string, init?: object) => undiciFetch(url, { ...init, dispatcher })) as unknown as HttpOptions['fetch'];
}
