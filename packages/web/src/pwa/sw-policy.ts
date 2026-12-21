export type FetchStrategy = 'network_only' | 'cache_first' | 'network_first';

/**
 * Pure PWA fetch routing policy mirrored inside public/sw.js (INV-WEB-08):
 * - All non-GET requests, /api/*, and /api/ws MUST bypass cache (network_only).
 * - Content-hashed /assets/* bundles use cache_first.
 * - HTML navigation shell routes use network_first.
 */
export function classifyFetchStrategy(pathname: string, method: string): FetchStrategy {
  if (method.toUpperCase() !== 'GET') return 'network_only';
  if (pathname === '/api' || pathname.startsWith('/api/')) return 'network_only';
  if (pathname.startsWith('/assets/')) return 'cache_first';
  return 'network_first';
}
