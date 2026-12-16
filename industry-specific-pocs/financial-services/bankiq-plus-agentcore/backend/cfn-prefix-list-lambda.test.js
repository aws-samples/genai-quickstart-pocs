// Unit tests for the CloudFormation custom resource that looks up the
// CloudFront origin-facing prefix list ID (cfn/lambda/cloudfront-prefix-list.js).
// The EC2 client and the HTTPS response channel are mocked; no AWS calls.
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const modulePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cfn', 'lambda', 'cloudfront-prefix-list.js');
const fn = require(modulePath);

const NAME = 'com.amazonaws.global.cloudfront.origin-facing';
const event = (over = {}) => ({
  RequestType: 'Create', ResponseURL: 'https://cfn-response.example.com/bucket/key?sig=abc',
  StackId: 'stack-1', RequestId: 'req-1', LogicalResourceId: 'CloudFrontPrefixList', ...over,
});

describe('cloudfront-prefix-list custom resource: run()', () => {
  it('Create: returns the prefix list ID found by name', async () => {
    const describe_ = vi.fn().mockResolvedValue({ PrefixLists: [{ PrefixListId: 'pl-0123456789abcdef0' }] });
    const send = vi.fn().mockResolvedValue();
    await fn.run(event(), describe_, send);
    expect(describe_).toHaveBeenCalledWith({ Filters: [{ Name: 'prefix-list-name', Values: [NAME] }] });
    expect(send).toHaveBeenCalledWith(expect.anything(), 'SUCCESS', 'ok', { PrefixListId: 'pl-0123456789abcdef0' }, 'cloudfront-origin-facing-prefix-list');
  });

  it('Update: keeps the existing physical ID', async () => {
    const send = vi.fn().mockResolvedValue();
    await fn.run(event({ RequestType: 'Update', PhysicalResourceId: 'existing-id' }),
      vi.fn().mockResolvedValue({ PrefixLists: [{ PrefixListId: 'pl-1' }] }), send);
    expect(send).toHaveBeenCalledWith(expect.anything(), 'SUCCESS', 'ok', { PrefixListId: 'pl-1' }, 'existing-id');
  });

  it('not found: reports FAILED so the stack fails fast instead of hanging', async () => {
    for (const out of [{ PrefixLists: [] }, {}]) {
      const send = vi.fn().mockResolvedValue();
      await fn.run(event(), vi.fn().mockResolvedValue(out), send);
      expect(send).toHaveBeenCalledWith(expect.anything(), 'FAILED', `Prefix list ${NAME} not found in this Region`, {}, 'cloudfront-origin-facing-prefix-list');
    }
  });

  it('failure response that cannot be delivered is logged (message only) and does not throw', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const send = vi.fn().mockRejectedValue(new Error('PUT failed https://cfn-response.example.com/bucket/key?sig=abc'));
      await expect(fn.run(event(), vi.fn().mockRejectedValue(new Error('ec2 down')), send)).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('PUT failed https://cfn-response.example.com/bucket/key?sig=abc');
    } finally {
      spy.mockRestore();
    }
  });

  it('Delete: succeeds without calling EC2', async () => {
    const describe_ = vi.fn();
    const send = vi.fn().mockResolvedValue();
    await fn.run(event({ RequestType: 'Delete', PhysicalResourceId: 'existing-id' }), describe_, send);
    expect(describe_).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.anything(), 'SUCCESS', 'deleted', {}, 'existing-id');
  });

  it('EC2 error: reports FAILED with the error message (Error and non-Error values)', async () => {
    const send = vi.fn().mockResolvedValue();
    await fn.run(event(), vi.fn().mockRejectedValue(new Error('UnauthorizedOperation')), send);
    expect(send).toHaveBeenLastCalledWith(expect.anything(), 'FAILED', 'UnauthorizedOperation', {}, 'cloudfront-origin-facing-prefix-list');
    await fn.run(event(), vi.fn().mockRejectedValue('boom'), send);
    expect(send).toHaveBeenLastCalledWith(expect.anything(), 'FAILED', 'boom', {}, 'cloudfront-origin-facing-prefix-list');
  });
});

describe('cloudfront-prefix-list custom resource: send()', () => {
  it('PUTs the CloudFormation response document to the pre-signed URL', async () => {
    let options; let written;
    const httpsLib = {
      request: vi.fn((opts, cb) => {
        options = opts;
        const res = { resume: vi.fn(), on: (ev, h) => { if (ev === 'end') h(); } };
        return { on: vi.fn(), end: (body) => { written = body; cb(res); } };
      }),
    };
    await fn.send(event(), 'SUCCESS', 'ok', { PrefixListId: 'pl-1' }, 'pid', httpsLib);
    expect(options).toMatchObject({ hostname: 'cfn-response.example.com', path: '/bucket/key?sig=abc', method: 'PUT' });
    expect(options.headers['content-type']).toBe('');
    expect(options.headers['content-length']).toBe(Buffer.byteLength(written));
    expect(JSON.parse(written)).toEqual({
      Status: 'SUCCESS', Reason: 'ok', PhysicalResourceId: 'pid', StackId: 'stack-1',
      RequestId: 'req-1', LogicalResourceId: 'CloudFrontPrefixList', Data: { PrefixListId: 'pl-1' },
    });
  });

  it('rejects when the request errors', async () => {
    const httpsLib = {
      request: () => ({ on: (ev, h) => { if (ev === 'error') h(new Error('ECONNRESET')); }, end: vi.fn() }),
    };
    await expect(fn.send(event(), 'SUCCESS', 'ok', {}, 'pid', httpsLib)).rejects.toThrow('ECONNRESET');
  });
});

describe('cloudfront-prefix-list custom resource: handler()', () => {
  it('wires the SDK EC2 client to run() and sends the response', async () => {
    const Module = require('node:module');
    const original = Module._load;
    const sent = vi.fn();
    const ec2Send = vi.fn().mockResolvedValue({ PrefixLists: [{ PrefixListId: 'pl-9' }] });
    class EC2Client { constructor(cfg) { this.cfg = cfg; } send(cmd) { return ec2Send(cmd); } }
    class DescribeManagedPrefixListsCommand { constructor(input) { this.input = input; } }
    Module._load = function load(request, ...rest) {
      if (request === '@aws-sdk/client-ec2') return { EC2Client, DescribeManagedPrefixListsCommand };
      return original.call(this, request, ...rest);
    };
    const httpsLib = {
      request: (opts, cb) => ({ on: vi.fn(), end: (body) => { sent(JSON.parse(body)); cb({ resume: vi.fn(), on: (ev, h) => ev === 'end' && h() }); } }),
    };
    const realHttps = require('node:https');
    const realRequest = realHttps.request;
    realHttps.request = httpsLib.request;
    try {
      await fn.handler(event());
    } finally {
      Module._load = original;
      realHttps.request = realRequest;
    }
    expect(ec2Send.mock.calls[0][0]).toBeInstanceOf(DescribeManagedPrefixListsCommand);
    expect(ec2Send.mock.calls[0][0].input.Filters[0].Values).toEqual([NAME]);
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ Status: 'SUCCESS', Data: { PrefixListId: 'pl-9' } }));
  });
});
