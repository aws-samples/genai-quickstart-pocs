import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { createRequire } from 'module';
import { inspect } from 'util';
import request from 'supertest';

// Error responses must not carry exception text or error codes. Each test makes
// a dependency of a real route throw an error that contains SECRET, then checks
// that SECRET is absent from the response (status line, headers and body) and
// present in the server log. No AWS or network call is made: https.request
// and axios.get are mocked, and the S3 client is never reached.
const require = createRequire(import.meta.url);
const https = require('https');
const axios = require('axios');

const SECRET = 'secret-internal-detail /srv/app/internal.js:42 AKIAEXAMPLE';

let app;
let logSpies;

const logged = () => logSpies.map((s) => inspect(s.mock.calls, { depth: 6 })).join('\n');
const wire = (res) => JSON.stringify({ body: res.body, text: res.text, headers: res.headers });

beforeAll(async () => {
  process.env.AUTH_ENABLED = 'false';
  process.env.AGENTCORE_AGENT_ARN = 'arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/test-agent';
  // Static fake credentials let SigV4 signing resolve locally.
  process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLETEST';
  process.env.AWS_SECRET_ACCESS_KEY = 'not-a-real-secret';
  const mod = await import('./server.js');
  app = mod.default || mod;
});

beforeEach(() => {
  vi.restoreAllMocks();
  logSpies = ['log', 'info', 'warn', 'error', 'debug'].map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  vi.spyOn(https, 'request').mockImplementation(() => {
    const err = new Error(SECRET);
    err.code = 'ECODE_LEAK_MARKER';
    throw err;
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

const expectNoLeak = (res) => {
  const text = wire(res);
  expect(text).not.toContain('secret-internal-detail');
  expect(text).not.toContain('AKIAEXAMPLE');
  expect(text).not.toContain('ECODE_LEAK_MARKER');
};

async function waitForJob(jobId, path) {
  for (let i = 0; i < 50; i++) {
    const res = await request(app).get(path);
    if (res.status !== 200 || !['pending', 'processing'].includes(res.body.status)) return res;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`job ${jobId} did not finish`);
}

describe('error responses do not expose exception details', () => {
  it('POST /api/invoke-agent', async () => {
    const res = await request(app).post('/api/invoke-agent').send({ inputText: 'hi' });
    expect(res.status).toBe(500);
    expectNoLeak(res);
    expect(res.body.code).toBeUndefined();
    expect(logged()).toContain('secret-internal-detail');
  });

  it('async job: failed job result is generic', async () => {
    const sub = await request(app).post('/api/jobs/submit').send({ inputText: 'hi' });
    expect(sub.status).toBe(200);
    const res = await waitForJob(sub.body.jobId, `/api/jobs/${sub.body.jobId}/result`);
    expect(res.status).toBe(500);
    expect(res.body.status).toBe('failed');
    expectNoLeak(res);
    expect(logged()).toContain('secret-internal-detail');
  });

  it('POST /api/chat when the job fails', async () => {
    const res = await request(app).post('/api/chat').send({ message: 'hi' });
    expect(res.status).toBe(500);
    expectNoLeak(res);
    expect(logged()).toContain('secret-internal-detail');
  });

  it('POST /api/upload-pdf-agent when the agent job fails', async () => {
    const res = await request(app)
      .post('/api/upload-pdf-agent')
      .send({ files: [{ name: 'r.pdf', size: 3, content: 'AAAA' }] });
    expect(res.status).toBe(500);
    expectNoLeak(res);
    expect(res.body.fallback).toBe('Use /api/upload-pdf for direct upload');
    expect(logged()).toContain('secret-internal-detail');
  });

  it('POST /api/get-sec-filings when SEC lookup throws', async () => {
    vi.spyOn(axios, 'get').mockRejectedValue(Object.assign(new Error(SECRET), { code: 'ECODE_LEAK_MARKER' }));
    const res = await request(app).post('/api/get-sec-filings').send({ bankName: 'X', cik: '1234567' });
    expect(res.body.success).toBe(false);
    expectNoLeak(res);
    expect(logged()).toContain('secret-internal-detail');
  });

  it('POST /api/search-banks when the handler throws', async () => {
    // A non-string query makes the handler throw a TypeError.
    const res = await request(app).post('/api/search-banks').send({ query: 123 });
    expect(res.status).toBe(500);
    expect(wire(res)).not.toContain('toLowerCase');
    expect(logged()).toContain('toLowerCase');
  });

  it('POST /api/upload-pdf when processing throws', async () => {
    // A null entry makes the handler throw a TypeError.
    const res = await request(app).post('/api/upload-pdf').send({ files: [null] });
    expect(res.status).toBe(500);
    expect(wire(res)).not.toContain('Cannot read properties');
    expect(logged()).toContain('Cannot read properties');
  });

  it('POST /api/analyze-local-data when the agent call fails', async () => {
    const res = await request(app)
      .post('/api/analyze-local-data')
      .send({ data: [], baseBank: 'A', peerBanks: ['B'], metric: 'ROA' });
    expect(res.status).toBe(500);
    expectNoLeak(res);
    expect(logged()).toContain('secret-internal-detail');
  });
});
