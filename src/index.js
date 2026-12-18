import { JobProcessor } from './job-processor.js';

const HEALTH_PATH = '/health';
const ROOT_PATH = '/';
const PLAIN_TEXT_HINT = 'Ticker Backend Worker - Use /health for status';

function methodNotAllowed() {
  return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
    status: 405,
    headers: {
      'Content-Type': 'application/json',
      Allow: 'GET, HEAD'
    }
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method;

    if (url.pathname === HEALTH_PATH) {
      if (method !== 'GET' && method !== 'HEAD') {
        return methodNotAllowed();
      }

      const headers = {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store'
      };

      if (method === 'HEAD') {
        return new Response(null, { status: 200, headers });
      }

      return new Response(JSON.stringify({
        status: 'ok',
        timestamp: new Date().toISOString(),
        service: 'ticker-backend-worker'
      }), {
        status: 200,
        headers
      });
    }

    if (url.pathname === ROOT_PATH) {
      if (method !== 'GET' && method !== 'HEAD') {
        return methodNotAllowed();
      }

      const headers = { 'Content-Type': 'text/plain' };
      return new Response(method === 'HEAD' ? null : PLAIN_TEXT_HINT, {
        status: 200,
        headers
      });
    }

    return new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' }
    });
  },

  async scheduled(_event, env) {
    console.log('Cron job triggered at:', new Date().toISOString());

    try {
      const processor = new JobProcessor(env);

      // Perform health check first
      const isHealthy = await processor.performHealthCheck();
      if (!isHealthy) {
        console.error('API health check failed, skipping job processing');
        return;
      }

      // Process the job queue
      await processor.processQueue();

      // Get current job statistics
      await processor.getJobStats();

      // Clean up old jobs (if needed)
      await processor.cleanupOldJobs();

      console.log('Scheduled job completed successfully');
    } catch (error) {
      console.error('Scheduled job failed:', error);
      throw error;
    }
  }
};
