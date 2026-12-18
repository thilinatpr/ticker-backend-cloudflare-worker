/**
 * Job processing utilities for Cloudflare Worker cron jobs
 */

const DEFAULT_TIMEOUT_MS = 10000;

function validateTimeoutMs(value, variableName) {
  let timeoutMs;

  if (typeof value === 'number') {
    timeoutMs = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    timeoutMs = Number(value.trim());
  } else {
    throw new Error(
      `Invalid ${variableName}: must be a positive finite number of milliseconds`
    );
  }

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `Invalid ${variableName}: must be a positive finite number of milliseconds`
    );
  }

  return timeoutMs;
}

function normalizeBaseUrl(value) {
  const normalized = value.trim().replace(/\/+$/, '');
  let parsedUrl;

  try {
    parsedUrl = new URL(normalized);
  } catch {
    throw new Error('Invalid TICKER_API_BASE_URL: must be a valid http(s) URL');
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Invalid TICKER_API_BASE_URL: must be a valid http(s) URL');
  }

  return normalized;
}

export class JobProcessor {
  constructor(env = {}, options = {}) {
    const missingVariables = [];

    if (typeof env.TICKER_API_BASE_URL !== 'string' || env.TICKER_API_BASE_URL.trim() === '') {
      missingVariables.push('TICKER_API_BASE_URL');
    }
    if (typeof env.TICKER_API_KEY !== 'string' || env.TICKER_API_KEY.trim() === '') {
      missingVariables.push('TICKER_API_KEY');
    }

    if (missingVariables.length > 0) {
      throw new Error(`Missing required environment variables: ${missingVariables.join(', ')}`);
    }

    this.env = env;
    this.apiBaseUrl = normalizeBaseUrl(env.TICKER_API_BASE_URL);
    this.apiKey = env.TICKER_API_KEY.trim();

    if (options.timeoutMs !== undefined) {
      this.timeoutMs = validateTimeoutMs(options.timeoutMs, 'timeoutMs');
    } else if (env.TICKER_API_TIMEOUT_MS !== undefined && env.TICKER_API_TIMEOUT_MS !== null) {
      this.timeoutMs = validateTimeoutMs(env.TICKER_API_TIMEOUT_MS, 'TICKER_API_TIMEOUT_MS');
    } else {
      this.timeoutMs = DEFAULT_TIMEOUT_MS;
    }

    const fetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
    if (typeof fetchImpl !== 'function') {
      throw new Error('Invalid fetchImpl: must be a function');
    }
    this.fetchImpl = fetchImpl;
  }

  async requestJson(path, { method = 'GET', headers = {}, body, errorMessage } = {}) {
    const url = `${this.apiBaseUrl}${path}`;
    const controller = new AbortController();
    let timerId;
    let timeoutError = null;

    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => {
        timeoutError = new Error(
          `Ticker API request timed out after ${this.timeoutMs}ms (${method} ${path})`
        );
        timeoutError.code = 'TICKER_API_TIMEOUT';
        controller.abort();
        reject(timeoutError);
      }, this.timeoutMs);
    });

    const requestPromise = (async () => {
      const response = await this.fetchImpl(url, {
        method,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'CloudflareWorker/1.0',
          'X-API-Key': this.apiKey,
          ...headers
        },
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal
      });

      if (!response.ok) {
        const message = errorMessage
          ? errorMessage(response)
          : `Ticker API request failed: ${response.status} ${response.statusText}`;
        const error = new Error(message);
        error.status = response.status;
        error.statusText = response.statusText;
        throw error;
      }

      if (typeof response.text === 'function') {
        const text = await response.text();
        return text.trim() === '' ? null : JSON.parse(text);
      }

      return response.json();
    })();

    try {
      return await Promise.race([requestPromise, timeoutPromise]);
    } catch (error) {
      if (timeoutError) {
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timerId);
    }
  }

  async processQueue() {
    console.log('Starting queue processing...');

    try {
      const result = await this.requestJson('/api/process-queue', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        errorMessage: (response) =>
          `Queue processing failed: ${response.status} ${response.statusText}`
      });

      console.log('Queue processing completed:', result);
      return result;
    } catch (error) {
      console.error('Queue processing error:', error);
      throw error;
    }
  }

  async getJobStats() {
    try {
      const stats = await this.requestJson('/api/jobs?limit=10', {
        errorMessage: (response) => `Failed to get job stats: ${response.status}`
      });

      console.log('Current job stats:', stats);
      return stats;
    } catch (error) {
      console.error('Failed to get job stats:', error);
      return null;
    }
  }

  async cleanupOldJobs() {
    console.log('Cleaning up old completed jobs...');

    try {
      // Get jobs older than 7 days
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const oldJobs = await this.requestJson(
        `/api/jobs?status=completed&before=${sevenDaysAgo.toISOString()}`,
        {
          errorMessage: (response) => `Cleanup request failed: ${response.status}`
        }
      );

      console.log(`Found ${oldJobs?.jobs?.length || 0} old jobs for cleanup`);

      // Note: Actual cleanup would require a DELETE endpoint in your API
      // This is just monitoring for now
    } catch (error) {
      console.error('Cleanup job failed:', error);
    }
  }

  async performHealthCheck() {
    try {
      const health = await this.requestJson('/api/health');

      console.log('API health check passed:', health);
      return true;
    } catch (error) {
      if (error.status !== undefined) {
        console.error('API health check failed:', error.status);
      } else {
        console.error('Health check error:', error);
      }
      return false;
    }
  }
}
