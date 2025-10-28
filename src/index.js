// Configuration helpers
function getConfig(env) {
  const allowedUrlsEnv = env.ALLOWED_URLS || '';

  return {
    allowedUrls: allowedUrlsEnv ? allowedUrlsEnv.split(',').map(u => u.trim()) : [],
    timeoutMs: parseInt(env.TIMEOUT_MS || '20000', 10),
    maxAttempts: parseInt(env.MAX_ATTEMPTS || '2', 10),
    cacheTtlSeconds: parseInt(env.CACHE_TTL_SECONDS || '300', 10),
    verbose: env.VERBOSE === 'true',
  };
}

// CORS headers
function getCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
  };
}

// User agent string
function getUserAgent() {
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
    'AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/141.0.0.0 Safari/537.36';
}

// Request validation
function validateRequest(request, corsHeaders) {
  switch (request.method) {
  case 'HEAD':
  case 'OPTIONS':
    return new Response(null, { headers: corsHeaders });
  case 'GET':
    return null; // Valid GET request
  default:
    return new Response(
      'Method Not Allowed',
      {
        status: 405,
        headers: { ...corsHeaders, 'Allow': 'GET,HEAD,OPTIONS' },
      },
    );
  }
}

// URL validation
function validateTargetUrl(targetUrl, allowedUrls, corsHeaders, verbose) {
  if (!targetUrl) {
    if (verbose) console.warn('⚠️ Missing ?url parameter.');
    return new Response('Missing ?url parameter', {
      status: 400,
      headers: corsHeaders,
    });
  }

  if (allowedUrls.length > 0) {
    const isAllowed = allowedUrls.some(allowedUrl => targetUrl.startsWith(allowedUrl));

    if (!isAllowed) {
      if (verbose) console.warn(`🚫 Blocked unauthorized URL: ${targetUrl}`);
      return new Response('Forbidden: URL not in allowed list', {
        status: 403,
        headers: corsHeaders,
      });
    }
  } else {
    if (verbose) console.log('🌐 Open proxy mode: ALLOWED_URLS not configured, allowing all URLs');
  }

  return null; // Valid URL
}

// Cache operations
async function getCachedResponse(targetUrl, corsHeaders, verbose) {
  const cacheKey = new Request(targetUrl, { method: 'GET' });
  const cache = caches.default;
  const cachedResponse = await cache.match(cacheKey);

  if (!cachedResponse) {
    return null;
  }

  if (verbose) console.log('💾 Serving from cache');
  const body = await cachedResponse.arrayBuffer();

  const headers = new Headers(cachedResponse.headers);
  for (const [key, value] of Object.entries(corsHeaders)) {
    headers.set(key, value);
  }
  headers.set('Content-Type', cachedResponse.headers.get('content-type') || 'text/html; charset=utf-8');
  headers.set('X-Proxy-Cache', 'HIT');
  headers.set('X-Proxy-Cached-At', cachedResponse.headers.get('X-Proxy-Cached-At') || 'unknown');

  return new Response(body, {
    status: cachedResponse.status,
    headers,
  });
}

// Fetch with retry logic
async function fetchWithRetry(targetUrl, userAgent, timeoutMs, maxAttempts, verbose, attempt = 1) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (verbose) console.log(`🌐 Fetching URL (attempt ${attempt}): ${targetUrl}`);
    const response = await fetch(targetUrl, {
      headers: { 'User-Agent': userAgent },
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);

    if (attempt < maxAttempts) {
      const backoffMs = 200 * attempt; // 200ms, 400ms, 600ms, etc.
      if (verbose) console.warn(`⚠️ Fetch attempt ${attempt} failed — retrying in ${backoffMs}ms...`);
      await new Promise(resolve => setTimeout(resolve, backoffMs));
      return fetchWithRetry(targetUrl, userAgent, timeoutMs, maxAttempts, verbose, attempt + 1);
    }

    throw error;
  }
}

// Cache the response
async function cacheResponse(targetUrl, response, cacheTtlSeconds) {
  const cacheKey = new Request(targetUrl, { method: 'GET' });
  const cache = caches.default;

  const headers = new Headers(response.headers);
  headers.set('Cache-Control', `public, max-age=${cacheTtlSeconds}`);
  headers.set('X-Proxy-Cached-At', new Date().toISOString());

  await cache.put(cacheKey, new Response(response.body, {
    status: response.status,
    headers,
  }));
}

// Build proxy response
function buildProxyResponse(response, body, corsHeaders, verbose) {
  if (verbose) console.log(`✅ Successfully fetched (${response.status}) — sending back response.`);

  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders)) {
    headers.set(key, value);
  }
  headers.set('Content-Type', response.headers.get('content-type') || 'text/html; charset=utf-8');
  headers.set('X-Proxy-Cache', 'MISS');
  headers.set('X-Proxy-Fetched-At', new Date().toISOString());

  return new Response(body, {
    status: response.status,
    headers,
  });
}

// Error handling
function handleError(error, corsHeaders, verbose) {
  if (error.name === 'AbortError') {
    if (verbose) console.error('⏰ Proxy request timed out.');
    return new Response('Proxy request timed out.', {
      status: 504,
      headers: corsHeaders,
    });
  }

  if (verbose) console.error('❌ Proxy error:', error.message);
  return new Response('Proxy error: ' + error.message, {
    status: 500,
    headers: corsHeaders,
  });
}

// Main fetch handler
export default {
  async fetch(request, env) {
    const corsHeaders = getCorsHeaders();

    // Validate HTTP method
    const methodValidation = validateRequest(request, corsHeaders);
    if (methodValidation) {
      return methodValidation;
    }

    // Parse request parameters
    const url = new URL(request.url);
    const targetUrl = url.searchParams.get('url');
    const allowCachedResponse = url.searchParams.get('cache') !== 'false';

    // Get configuration
    const config = getConfig(env);

    if (config.verbose) console.log('🔗 Incoming proxy request:', targetUrl || '(no URL provided)');

    // Validate target URL
    const urlValidation = validateTargetUrl(targetUrl, config.allowedUrls, corsHeaders, config.verbose);
    if (urlValidation) {
      return urlValidation;
    }

    try {
      // Try to serve from cache
      if (allowCachedResponse) {
        const cachedResponse = await getCachedResponse(targetUrl, corsHeaders, config.verbose);
        if (cachedResponse) {
          return cachedResponse;
        }
      } else {
        if (config.verbose) console.log('🚫 Cache bypassed (cache=false)');
      }

      // Fetch from origin with retry (only if not served from cache)
      const userAgent = getUserAgent();
      const response = await fetchWithRetry(
        targetUrl,
        userAgent,
        config.timeoutMs,
        config.maxAttempts,
        config.verbose,
      );

      // Clone response for caching, then read body
      const responseForCache = response.clone();
      const body = await response.arrayBuffer();

      // Cache successful fresh responses
      if (response.ok) {
        await cacheResponse(targetUrl, responseForCache, config.cacheTtlSeconds);
      }

      // Return proxy response
      return buildProxyResponse(response, body, corsHeaders, config.verbose);
    } catch (error) {
      return handleError(error, corsHeaders, config.verbose);
    }
  },
};
