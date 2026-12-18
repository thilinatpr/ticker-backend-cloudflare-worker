import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

function jsonResponse(body, { status = 200, statusText = 'OK' } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'Content-Type': 'application/json' }
  });
}

async function captureConsole(fn) {
  const logs = [];
  const errors = [];
  const originalLog = console.log;
  const originalError = console.error;

  console.log = (...args) => logs.push(args);
  console.error = (...args) => errors.push(args);

  try {
    const result = await fn();
    return { result, logs, errors };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

async function withGlobalFetch(fetchImpl, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;

  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('GET /health returns the health payload with no-store caching', async () => {
  const response = await worker.fetch(new Request('https://worker.example/health'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.headers.get('cache-control'), 'no-store');

  const body = await response.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.service, 'ticker-backend-worker');
  assert.equal(new Date(body.timestamp).toISOString(), body.timestamp);
});

test('HEAD /health returns the same headers with an empty body', async () => {
  const response = await worker.fetch(
    new Request('https://worker.example/health', { method: 'HEAD' })
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), '');
});

test('GET and HEAD / keep the plain-text hint', async () => {
  const getResponse = await worker.fetch(new Request('https://worker.example/'));
  assert.equal(getResponse.status, 200);
  assert.equal(getResponse.headers.get('content-type'), 'text/plain');
  assert.equal(await getResponse.text(), 'Ticker Backend Worker - Use /health for status');

  const headResponse = await worker.fetch(
    new Request('https://worker.example/', { method: 'HEAD' })
  );
  assert.equal(headResponse.status, 200);
  assert.equal(headResponse.headers.get('content-type'), 'text/plain');
  assert.equal(await headResponse.text(), '');
});

test('unsupported methods on /health and / return 405 with Allow', async () => {
  for (const path of ['/health', '/']) {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const response = await worker.fetch(
        new Request(`https://worker.example${path}`, { method })
      );

      assert.equal(response.status, 405, `${method} ${path}`);
      assert.equal(response.headers.get('allow'), 'GET, HEAD');
      assert.equal(response.headers.get('content-type'), 'application/json');
      assert.deepEqual(await response.json(), { error: 'method_not_allowed' });
    }
  }
});

test('unknown paths return 404 JSON for any method', async () => {
  for (const method of ['GET', 'HEAD', 'POST']) {
    const response = await worker.fetch(
      new Request('https://worker.example/unknown', { method })
    );

    assert.equal(response.status, 404, method);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.deepEqual(await response.json(), { error: 'not_found' });
  }
});

test('scheduled happy path calls endpoints in order with expected headers', async () => {
  const calls = [];
  const env = {
    TICKER_API_BASE_URL: 'https://api.example.com/',
    TICKER_API_KEY: 'scheduled-key',
    TICKER_API_TIMEOUT_MS: '500'
  };

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const parsed = new URL(url);

    if (parsed.pathname === '/api/health') {
      return jsonResponse({ status: 'ok' });
    }
    if (parsed.pathname === '/api/process-queue') {
      return jsonResponse({ processed: 1 });
    }
    if (parsed.pathname === '/api/jobs' && parsed.searchParams.get('limit') === '10') {
      return jsonResponse({ jobs: [], total: 0 });
    }
    if (parsed.pathname === '/api/jobs' && parsed.searchParams.get('status') === 'completed') {
      return jsonResponse({ jobs: [] });
    }

    throw new Error(`Unexpected request: ${url}`);
  };

  await withGlobalFetch(fetchImpl, async () => {
    await captureConsole(() => worker.scheduled({}, env));
  });

  assert.equal(calls.length, 4);
  assert.deepEqual(
    calls.map(({ url }) => new URL(url).pathname),
    ['/api/health', '/api/process-queue', '/api/jobs', '/api/jobs']
  );

  const statsUrl = new URL(calls[2].url);
  assert.equal(statsUrl.searchParams.get('limit'), '10');

  const cleanupUrl = new URL(calls[3].url);
  assert.equal(cleanupUrl.searchParams.get('status'), 'completed');
  assert.ok(cleanupUrl.searchParams.get('before'));

  assert.deepEqual(calls.map(({ init }) => init.method), ['GET', 'POST', 'GET', 'GET']);

  for (const { init } of calls) {
    assert.equal(init.headers.Accept, 'application/json');
    assert.equal(init.headers['User-Agent'], 'CloudflareWorker/1.0');
    assert.equal(init.headers['X-API-Key'], 'scheduled-key');
    assert.ok(init.signal instanceof AbortSignal);
  }

  assert.equal(calls[1].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].init.headers['Content-Type'], undefined);
});

test('scheduled stops after a failed health check', async () => {
  const calls = [];
  const env = {
    TICKER_API_BASE_URL: 'https://api.example.com',
    TICKER_API_KEY: 'scheduled-key'
  };

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse({ status: 'down' }, { status: 503, statusText: 'Service Unavailable' });
  };

  await withGlobalFetch(fetchImpl, async () => {
    await captureConsole(() => worker.scheduled({}, env));
  });

  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith('/api/health'));
});

test('scheduled rejects and stops when queue processing fails', async () => {
  const calls = [];
  const env = {
    TICKER_API_BASE_URL: 'https://api.example.com',
    TICKER_API_KEY: 'scheduled-key'
  };

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/api/health')) {
      return jsonResponse({ status: 'ok' });
    }
    if (url.endsWith('/api/process-queue')) {
      return jsonResponse({ detail: 'secret' }, {
        status: 500,
        statusText: 'Internal Server Error'
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  await withGlobalFetch(fetchImpl, async () => {
    await captureConsole(async () => {
      await assert.rejects(
        worker.scheduled({}, env),
        { message: 'Queue processing failed: 500 Internal Server Error' }
      );
    });
  });

  assert.equal(calls.length, 2);
});

test('scheduled continues to cleanup when job stats fail', async () => {
  const calls = [];
  const env = {
    TICKER_API_BASE_URL: 'https://api.example.com',
    TICKER_API_KEY: 'scheduled-key'
  };

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const parsed = new URL(url);

    if (parsed.pathname === '/api/health') {
      return jsonResponse({ status: 'ok' });
    }
    if (parsed.pathname === '/api/process-queue') {
      return jsonResponse({ processed: 1 });
    }
    if (parsed.pathname === '/api/jobs' && parsed.searchParams.get('limit') === '10') {
      return jsonResponse({ detail: 'stats failed' }, {
        status: 500,
        statusText: 'Internal Server Error'
      });
    }
    if (parsed.pathname === '/api/jobs' && parsed.searchParams.get('status') === 'completed') {
      return jsonResponse({ jobs: [] });
    }

    throw new Error(`Unexpected request: ${url}`);
  };

  await withGlobalFetch(fetchImpl, async () => {
    await captureConsole(() => worker.scheduled({}, env));
  });

  assert.equal(calls.length, 4);
  assert.ok(calls[3].url.includes('/api/jobs?status=completed&before='));
});

test('scheduled propagates configuration errors from JobProcessor construction', async () => {
  await captureConsole(async () => {
    await assert.rejects(
      worker.scheduled({}, {}),
      /Missing required environment variables: TICKER_API_BASE_URL, TICKER_API_KEY/
    );
  });
});
