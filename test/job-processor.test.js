import test from 'node:test';
import assert from 'node:assert/strict';
import { JobProcessor } from '../src/job-processor.js';

const BASE_ENV = {
  TICKER_API_BASE_URL: 'https://api.example.com',
  TICKER_API_KEY: 'secret-key'
};

function jsonResponse(body, { status = 200, statusText = 'OK' } = {}) {
  if (body === '') {
    return new Response(null, { status, statusText });
  }

  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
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

function flattenConsoleArgs(args) {
  return args
    .map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg)))
    .join(' ');
}

test('constructor reports all missing required environment variables', () => {
  assert.throws(
    () => new JobProcessor({}),
    /Missing required environment variables: TICKER_API_BASE_URL, TICKER_API_KEY/
  );

  assert.throws(
    () => new JobProcessor({ TICKER_API_BASE_URL: 'https://api.example.com' }),
    /Missing required environment variables: TICKER_API_KEY/
  );

  assert.throws(
    () => new JobProcessor({ ...BASE_ENV, TICKER_API_BASE_URL: '   ', TICKER_API_KEY: '  ' }),
    /Missing required environment variables: TICKER_API_BASE_URL, TICKER_API_KEY/
  );
});

test('constructor rejects invalid base URLs and normalizes valid configuration', () => {
  assert.throws(
    () => new JobProcessor({ ...BASE_ENV, TICKER_API_BASE_URL: 'not a url' }),
    /Invalid TICKER_API_BASE_URL/
  );
  assert.throws(
    () => new JobProcessor({ ...BASE_ENV, TICKER_API_BASE_URL: 'ftp://api.example.com' }),
    /Invalid TICKER_API_BASE_URL/
  );

  const processor = new JobProcessor({
    ...BASE_ENV,
    TICKER_API_BASE_URL: '  https://api.example.com///  ',
    TICKER_API_KEY: '  padded-key  '
  });

  assert.equal(processor.apiBaseUrl, 'https://api.example.com');
  assert.equal(processor.apiKey, 'padded-key');
  assert.equal(processor.timeoutMs, 10000);
});

test('constructor validates optional timeout configuration', () => {
  for (const value of ['0', '-1', 'abc', 'Infinity', 'NaN', '']) {
    assert.throws(
      () => new JobProcessor({ ...BASE_ENV, TICKER_API_TIMEOUT_MS: value }),
      /Invalid TICKER_API_TIMEOUT_MS: must be a positive finite number of milliseconds/
    );
  }

  assert.equal(new JobProcessor({ ...BASE_ENV, TICKER_API_TIMEOUT_MS: '250' }).timeoutMs, 250);
  assert.equal(new JobProcessor(BASE_ENV, { timeoutMs: 15 }).timeoutMs, 15);

  assert.throws(
    () => new JobProcessor(BASE_ENV, { timeoutMs: 0 }),
    /Invalid timeoutMs: must be a positive finite number of milliseconds/
  );
});

test('processQueue normalizes URL and sends expected POST headers', async () => {
  let captured;

  const processor = new JobProcessor(
    {
      TICKER_API_BASE_URL: '  https://api.example.com///  ',
      TICKER_API_KEY: '  secret-key  '
    },
    {
      fetchImpl: async (url, init) => {
        captured = { url, init };
        return jsonResponse({ processed: 3 });
      }
    }
  );

  const { result } = await captureConsole(() => processor.processQueue());

  assert.deepEqual(result, { processed: 3 });
  assert.equal(captured.url, 'https://api.example.com/api/process-queue');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers.Accept, 'application/json');
  assert.equal(captured.init.headers['Content-Type'], 'application/json');
  assert.equal(captured.init.headers['User-Agent'], 'CloudflareWorker/1.0');
  assert.equal(captured.init.headers['X-API-Key'], 'secret-key');
  assert.ok(captured.init.signal instanceof AbortSignal);
  assert.equal(captured.init.signal.aborted, false);
});

test('processQueue handles empty successful responses as null', async () => {
  const processor = new JobProcessor(BASE_ENV, {
    fetchImpl: async () => jsonResponse('')
  });

  const { result } = await captureConsole(() => processor.processQueue());
  assert.equal(result, null);
});

test('processQueue returns non-ok status errors without leaking upstream bodies', async () => {
  const upstreamSecret = 'UPSTREAM_SECRET_BODY';
  let bodyRead = false;

  const processor = new JobProcessor(BASE_ENV, {
    fetchImpl: async () => ({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      text: async () => {
        bodyRead = true;
        return upstreamSecret;
      },
      json: async () => {
        bodyRead = true;
        return { secret: upstreamSecret };
      }
    })
  });

  let caught;
  const { errors } = await captureConsole(async () => {
    try {
      await processor.processQueue();
    } catch (error) {
      caught = error;
    }
  });

  assert.ok(caught);
  assert.equal(caught.message, 'Queue processing failed: 502 Bad Gateway');
  assert.equal(bodyRead, false);
  assert.ok(!caught.message.includes(upstreamSecret));
  assert.ok(errors.every((args) => !flattenConsoleArgs(args).includes(upstreamSecret)));
});

test('performHealthCheck returns true only for ok responses', async () => {
  const okProcessor = new JobProcessor(BASE_ENV, {
    fetchImpl: async () => jsonResponse({ status: 'ok' })
  });
  const { result: okResult } = await captureConsole(() => okProcessor.performHealthCheck());
  assert.equal(okResult, true);

  let failureBodyRead = false;
  const failureProcessor = new JobProcessor(BASE_ENV, {
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      text: async () => {
        failureBodyRead = true;
        return 'unavailable';
      }
    })
  });
  const { result: failureResult } = await captureConsole(() =>
    failureProcessor.performHealthCheck()
  );
  assert.equal(failureResult, false);
  assert.equal(failureBodyRead, false);

  const networkProcessor = new JobProcessor(BASE_ENV, {
    fetchImpl: async () => {
      throw new Error('network error');
    }
  });
  const { result: networkResult } = await captureConsole(() =>
    networkProcessor.performHealthCheck()
  );
  assert.equal(networkResult, false);
});

test('getJobStats returns parsed JSON and falls back to null on failures', async () => {
  const processor = new JobProcessor(BASE_ENV, {
    fetchImpl: async () => jsonResponse({ jobs: [{ id: 1 }], total: 1 })
  });
  const { result } = await captureConsole(() => processor.getJobStats());
  assert.deepEqual(result, { jobs: [{ id: 1 }], total: 1 });

  const nonOkProcessor = new JobProcessor(BASE_ENV, {
    fetchImpl: async () => jsonResponse({ detail: 'secret' }, {
      status: 500,
      statusText: 'Internal Server Error'
    })
  });
  const { result: nonOkResult } = await captureConsole(() => nonOkProcessor.getJobStats());
  assert.equal(nonOkResult, null);

  const networkProcessor = new JobProcessor(BASE_ENV, {
    fetchImpl: async () => {
      throw new Error('network error');
    }
  });
  const { result: networkResult } = await captureConsole(() => networkProcessor.getJobStats());
  assert.equal(networkResult, null);
});

test('cleanupOldJobs requests completed jobs older than seven days with auth', async () => {
  let capturedUrl;
  let capturedInit;
  const before = Date.now();

  const processor = new JobProcessor(BASE_ENV, {
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return jsonResponse({ jobs: [{ id: 1 }, { id: 2 }] });
    }
  });

  await captureConsole(() => processor.cleanupOldJobs());
  const after = Date.now();

  const parsed = new URL(capturedUrl);
  assert.equal(parsed.origin, 'https://api.example.com');
  assert.equal(parsed.pathname, '/api/jobs');
  assert.equal(parsed.searchParams.get('status'), 'completed');
  assert.equal(capturedInit.method, 'GET');
  assert.equal(capturedInit.headers.Accept, 'application/json');
  assert.equal(capturedInit.headers['User-Agent'], 'CloudflareWorker/1.0');
  assert.equal(capturedInit.headers['X-API-Key'], 'secret-key');

  const beforeDate = Date.parse(parsed.searchParams.get('before'));
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  assert.ok(Number.isFinite(beforeDate));
  assert.ok(beforeDate >= before - sevenDaysMs - 1000);
  assert.ok(beforeDate <= after - sevenDaysMs + 1000);
});

test('cleanupOldJobs remains best-effort on non-ok and network errors', async () => {
  const nonOkProcessor = new JobProcessor(BASE_ENV, {
    fetchImpl: async () => jsonResponse({ detail: 'nope' }, { status: 500, statusText: 'Error' })
  });
  const { errors: nonOkErrors } = await captureConsole(() =>
    nonOkProcessor.cleanupOldJobs()
  );
  assert.ok(nonOkErrors.length > 0);

  const networkProcessor = new JobProcessor(BASE_ENV, {
    fetchImpl: async () => {
      throw new Error('network error');
    }
  });
  const { errors: networkErrors } = await captureConsole(() =>
    networkProcessor.cleanupOldJobs()
  );
  assert.ok(networkErrors.length > 0);
});

test('request timeout aborts the signal and throws TICKER_API_TIMEOUT', async () => {
  let aborted = false;
  let capturedSignal;
  const startedAt = Date.now();

  const processor = new JobProcessor(BASE_ENV, {
    timeoutMs: 20,
    fetchImpl: (url, init) => {
      capturedSignal = init.signal;
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted = true;
          const error = new Error('The operation was aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    }
  });

  let caught;
  await captureConsole(async () => {
    try {
      await processor.processQueue();
    } catch (error) {
      caught = error;
    }
  });

  assert.ok(caught);
  assert.equal(caught.code, 'TICKER_API_TIMEOUT');
  assert.equal(caught.message, 'Ticker API request timed out after 20ms (POST /api/process-queue)');
  assert.equal(aborted, true);
  assert.equal(capturedSignal.aborted, true);
  assert.ok(Date.now() - startedAt < 1000);
});

test('a stalled response body is bounded by the same timeout', async () => {
  const startedAt = Date.now();
  const processor = new JobProcessor(BASE_ENV, {
    timeoutMs: 20,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: () => new Promise(() => {})
    })
  });

  let caught;
  await captureConsole(async () => {
    try {
      await processor.processQueue();
    } catch (error) {
      caught = error;
    }
  });

  assert.ok(caught);
  assert.equal(caught.code, 'TICKER_API_TIMEOUT');
  assert.equal(caught.message, 'Ticker API request timed out after 20ms (POST /api/process-queue)');
  assert.ok(Date.now() - startedAt < 1000);
});
