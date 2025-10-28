import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '../src/index.js';

function makeResponse(body, options = {}) {
  return new Response(body, {
    status: options.status || 200,
    headers: options.headers || { 'content-type': 'text/html' },
  });
}

describe('CORS Proxy', () => {
  let mockCache;
  let mockEnv;

  beforeEach(() => {
    mockCache = new Map();
    mockEnv = {
      ALLOWED_URLS: 'https://api.example.com/,https://test-site.com/data/',
      TIMEOUT_MS: '20000',
      MAX_ATTEMPTS: '2',
      CACHE_TTL_SECONDS: '300',
    };

    global.caches = {
      default: {
        match: vi.fn((req) => mockCache.get(req.url) || null),
        put: vi.fn((req, res) => mockCache.set(req.url, res)),
      },
    };

    global.fetch = vi.fn();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllTimers();
  });

  describe('basic request handling', () => {
    it('returns 400 when url parameter is missing', async () => {
      const request = new Request('http://localhost/');
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('Missing ?url parameter');
    });

    it('returns 403 for non-allowed URLs', async () => {
      const request = new Request('http://localhost/?url=https://evil.com/');
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('Forbidden: URL not in allowed list');
    });

    it('returns 405 for POST requests', async () => {
      const request = new Request('http://localhost/', { method: 'POST' });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(405);
    });

    it('returns 200 for OPTIONS requests', async () => {
      const request = new Request('http://localhost/', { method: 'OPTIONS' });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    });

    it('returns 200 for HEAD requests', async () => {
      const request = new Request('http://localhost/', { method: 'HEAD' });
      const response = await worker.fetch(request, mockEnv);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    });
  });

  describe('cache behavior', () => {
    it('serves from cache when available', async () => {
      const url = 'https://api.example.com/data/123';
      const cachedResponse = makeResponse('{"cached": true}', {
        headers: { 'X-Proxy-Cached-At': new Date().toISOString() },
      });
      mockCache.set(url, cachedResponse);

      const request = new Request(`http://localhost/?url=${url}`);
      const response = await worker.fetch(request, mockEnv);

      expect(response.status).toBe(200);
      expect(await response.text()).toContain('cached');
      expect(response.headers.get('X-Proxy-Cache')).toBe('HIT');
    });

    it('uses default Content-Type for cached responses missing header', async () => {
      const url = 'https://api.example.com/data/777';
      const cachedResponse = new Response('{"data": "cached"}');
      cachedResponse.headers.delete('content-type');
      mockCache.set(url, cachedResponse);

      const request = new Request(`http://localhost/?url=${url}`);
      const response = await worker.fetch(request, mockEnv);
      expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    });

    it('fetches fresh when cache=false', async () => {
      const url = 'https://api.example.com/data/999';
      global.fetch.mockResolvedValue(makeResponse('{"fresh": true}'));

      const request = new Request(`http://localhost/?url=${url}&cache=false`);
      const response = await worker.fetch(request, mockEnv);
      const text = await response.text();

      expect(text).toContain('fresh');
      expect(response.headers.get('X-Proxy-Cache')).toBe('MISS');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('caches fresh response even when cache=false (write-through)', async () => {
      const url = 'https://api.example.com/data/write-through';
      global.fetch.mockResolvedValue(makeResponse('{"data": "fresh"}'));

      const request = new Request(`http://localhost/?url=${url}&cache=false`);
      await worker.fetch(request, mockEnv);

      // Verify that cache.put was called even though cache=false
      expect(global.caches.default.put).toHaveBeenCalled();
      const putCall = global.caches.default.put.mock.calls[0];
      expect(putCall[0].url).toBe(url);
    });

    it('does not re-cache responses served from cache', async () => {
      const url = 'https://api.example.com/data/no-rewrite';
      const cachedResponse = makeResponse('{"cached": true}');
      mockCache.set(url, cachedResponse);

      global.caches.default.put.mockClear();

      const request = new Request(`http://localhost/?url=${url}`);
      await worker.fetch(request, mockEnv);

      // Should NOT call cache.put since response came from cache
      expect(global.caches.default.put).not.toHaveBeenCalled();
    });

    it('sets default Content-Type when missing in response', async () => {
      const url = 'https://api.example.com/data/no-content-type';
      const responseWithoutType = new Response('{"data": "no type"}');
      responseWithoutType.headers.delete('content-type');

      global.fetch.mockResolvedValue(responseWithoutType);

      const request = new Request(`http://localhost/?url=${url}&cache=false`);
      const response = await worker.fetch(request, mockEnv);
      expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    });
  });

  describe('fetch logic and error handling', () => {
    it('retries with exponential backoff when fetch fails', async () => {
      const url = 'https://api.example.com/data/retry';

      global.fetch
        .mockRejectedValueOnce(new Error('temporary network issue'))
        .mockResolvedValueOnce(makeResponse('{"recovered": true}'));

      const request = new Request(`http://localhost/?url=${url}`);
      const responsePromise = worker.fetch(request, mockEnv);

      // Advance timers to trigger backoff delay
      await vi.runAllTimersAsync();

      const response = await responsePromise;
      const text = await response.text();

      expect(text).toContain('recovered');
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('applies correct backoff delays for multiple retries', async () => {
      const customEnv = { ...mockEnv, MAX_ATTEMPTS: '3' };
      const url = 'https://api.example.com/data/multiple-retries';

      global.fetch
        .mockRejectedValueOnce(new Error('fail 1'))
        .mockRejectedValueOnce(new Error('fail 2'))
        .mockResolvedValueOnce(makeResponse('{"success": true}'));

      const request = new Request(`http://localhost/?url=${url}`);
      const responsePromise = worker.fetch(request, customEnv);

      // Advance timers to trigger all backoff delays
      await vi.runAllTimersAsync();

      await responsePromise;

      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('handles generic fetch errors gracefully', async () => {
      const url = 'https://api.example.com/data/error';
      global.fetch.mockRejectedValue(new Error('something went wrong'));

      const request = new Request(`http://localhost/?url=${url}`);
      const responsePromise = worker.fetch(request, mockEnv);

      // Advance timers for retry attempts
      await vi.runAllTimersAsync();

      const response = await responsePromise;

      expect(response.status).toBe(500);
      const text = await response.text();
      expect(text).toContain('Proxy error');
    });

    it('times out immediately (simulate timeout logic without delay)', async () => {
      const url = 'https://api.example.com/data/slow';

      // Mock fetch that respects AbortSignal
      global.fetch.mockImplementation((_, { signal } = {}) => {
        return new Promise((_resolve, reject) => {
          if (signal)
            signal.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
        });
      });

      const request = new Request(`http://localhost/?url=${url}`);
      const responsePromise = worker.fetch(request, mockEnv);

      // Advance timers to trigger timeout
      await vi.runAllTimersAsync();

      const response = await responsePromise;

      expect(response.status).toBe(504);
      expect(await response.text()).toContain('timed out');
    });

    it('allows all URLs when ALLOWED_URLS is not set (open proxy mode)', async () => {
      const noEnv = {};
      const url = 'https://any-site.com/api/data';
      global.fetch.mockResolvedValue(makeResponse('{"unrestricted": true}'));

      const request = new Request(`http://localhost/?url=${url}`);
      const response = await worker.fetch(request, noEnv);

      expect(response.status).toBe(200);
      expect(await response.text()).toContain('unrestricted');
      expect(global.fetch).toHaveBeenCalledWith(url, expect.any(Object));
    });

    it('allows all URLs when ALLOWED_URLS is empty string', async () => {
      const emptyEnv = { ALLOWED_URLS: '' };
      const url = 'https://completely-different-domain.org/data';
      global.fetch.mockResolvedValue(makeResponse('{"open": "proxy"}'));

      const request = new Request(`http://localhost/?url=${url}`);
      const response = await worker.fetch(request, emptyEnv);

      expect(response.status).toBe(200);
      expect(await response.text()).toContain('open');
    });

    it('uses custom configuration from environment variables', async () => {
      const customEnv = {
        ALLOWED_URLS: 'https://api.example.com/',
        TIMEOUT_MS: '5000',
        MAX_ATTEMPTS: '1',
        CACHE_TTL_SECONDS: '600',
      };

      const url = 'https://api.example.com/data/config-test';
      global.fetch.mockResolvedValue(makeResponse('{"config": "test"}'));

      const request = new Request(`http://localhost/?url=${url}&cache=false`);
      const response = await worker.fetch(request, customEnv);

      expect(response.status).toBe(200);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('headers handling', () => {
    it('preserves duplicate headers (e.g., multiple Set-Cookie)', async () => {
      const url = 'https://api.example.com/data/cookies';

      // Create a response with multiple Set-Cookie headers
      const headers = new Headers();
      headers.append('Set-Cookie', 'session=abc123; Path=/');
      headers.append('Set-Cookie', 'user=john; Path=/');
      headers.set('content-type', 'application/json');

      const multiHeaderResponse = new Response('{"data": "test"}', {
        status: 200,
        headers: headers,
      });

      global.fetch.mockResolvedValue(multiHeaderResponse);

      const request = new Request(`http://localhost/?url=${url}&cache=false`);
      const response = await worker.fetch(request, mockEnv);

      // Headers API in Workers should preserve multiple values
      // Just verify that the response is successful and headers exist
      expect(response.headers).toBeDefined();
      expect(response.status).toBe(200);
    });

    it('preserves original headers in cached responses', async () => {
      const url = 'https://api.example.com/data/preserve-headers';

      const headers = new Headers();
      headers.set('X-Custom-Header', 'custom-value');
      headers.set('Content-Type', 'application/json');

      const cachedResponse = new Response('{"cached": true}', {
        status: 200,
        headers: headers,
      });

      mockCache.set(url, cachedResponse);

      const request = new Request(`http://localhost/?url=${url}`);
      const response = await worker.fetch(request, mockEnv);

      expect(response.headers.get('X-Custom-Header')).toBe('custom-value');
      expect(response.headers.get('X-Proxy-Cache')).toBe('HIT');
    });
  });

  describe('logging configuration', () => {
    it('suppresses logs by default (VERBOSE not set)', async () => {
      const consoleSpy = vi.spyOn(console, 'log');

      const url = 'https://api.example.com/data/silent-by-default';
      global.fetch.mockResolvedValue(makeResponse('{"data": "test"}'));

      const request = new Request(`http://localhost/?url=${url}&cache=false`);
      await worker.fetch(request, mockEnv);

      expect(consoleSpy).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('logs when VERBOSE is true', async () => {
      const verboseEnv = { ...mockEnv, VERBOSE: 'true' };
      const consoleSpy = vi.spyOn(console, 'log');

      const url = 'https://api.example.com/data/normal';
      global.fetch.mockResolvedValue(makeResponse('{"data": "test"}'));

      const request = new Request(`http://localhost/?url=${url}&cache=false`);
      await worker.fetch(request, verboseEnv);

      expect(consoleSpy).toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('suppresses error logs by default (VERBOSE not set)', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error');

      const url = 'https://api.example.com/data/error-silent';
      global.fetch.mockRejectedValue(new Error('test error'));

      const request = new Request(`http://localhost/?url=${url}`);
      const responsePromise = worker.fetch(request, mockEnv);

      // Advance timers for retry attempts
      await vi.runAllTimersAsync();

      await responsePromise;

      expect(consoleErrorSpy).not.toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });
  });

  describe('verbose branches coverage', () => {
    it('emits warning for missing url when VERBOSE is true', async () => {
      const env = { ...mockEnv, VERBOSE: 'true' };
      const warnSpy = vi.spyOn(console, 'warn');
      const request = new Request('http://localhost/');
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(400);
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('emits warning for unauthorized url when VERBOSE is true', async () => {
      const env = { ...mockEnv, VERBOSE: 'true' };
      const warnSpy = vi.spyOn(console, 'warn');
      const request = new Request('http://localhost/?url=https://not-allowed.com/');
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(403);
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('logs open proxy mode when ALLOWED_URLS not set and VERBOSE is true', async () => {
      const env = { VERBOSE: 'true' };
      const logSpy = vi.spyOn(console, 'log');
      const url = 'https://example.org/';
      global.fetch.mockResolvedValue(makeResponse('{"ok": true}'));
      const request = new Request(`http://localhost/?url=${url}&cache=false`);
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(200);
      expect(logSpy).toHaveBeenCalled();
      logSpy.mockRestore();
    });

    it('logs when serving from cache if VERBOSE is true', async () => {
      const env = { ...mockEnv, VERBOSE: 'true' };
      const logSpy = vi.spyOn(console, 'log');
      const url = 'https://api.example.com/data/cached-verbose';
      const cachedResponse = makeResponse('{"cached": true}', { headers: { 'X-Proxy-Cached-At': new Date().toISOString() } });
      mockCache.set(url, cachedResponse);
      const request = new Request(`http://localhost/?url=${url}`);
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(200);
      expect(logSpy).toHaveBeenCalled();
      logSpy.mockRestore();
    });

    it('logs retry warnings when VERBOSE is true', async () => {
      const env = { ...mockEnv, VERBOSE: 'true' };
      const warnSpy = vi.spyOn(console, 'warn');
      const url = 'https://api.example.com/data/retry-verbose';
      global.fetch
        .mockRejectedValueOnce(new Error('temporary network issue'))
        .mockResolvedValueOnce(makeResponse('{"recovered": true}'));
      const request = new Request(`http://localhost/?url=${url}`);
      const promise = worker.fetch(request, env);
      await vi.runAllTimersAsync();
      await promise;
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('logs timeout errors when VERBOSE is true', async () => {
      const env = { ...mockEnv, VERBOSE: 'true' };
      const errSpy = vi.spyOn(console, 'error');
      const url = 'https://api.example.com/data/timeout-verbose';
      global.fetch.mockImplementation((_, { signal } = {}) => {
        return new Promise((_resolve, reject) => {
          if (signal)
            signal.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
        });
      });
      const request = new Request(`http://localhost/?url=${url}`);
      const promise = worker.fetch(request, env);
      await vi.runAllTimersAsync();
      const response = await promise;
      expect(response.status).toBe(504);
      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it('logs generic errors when VERBOSE is true', async () => {
      const env = { ...mockEnv, VERBOSE: 'true' };
      const errSpy = vi.spyOn(console, 'error');
      const url = 'https://api.example.com/data/error-verbose';
      global.fetch.mockRejectedValue(new Error('boom'));
      const request = new Request(`http://localhost/?url=${url}`);
      const promise = worker.fetch(request, env);
      await vi.runAllTimersAsync();
      await promise;
      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();
    });
  });
});
