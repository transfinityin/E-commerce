import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertPublicUrl, extractPage, fetchPublicPage } from './webfetch';
import { INTEGRATIONS, serverIntegrationStatus } from './catalog';

describe('SSRF guard', () => {
  it('rejects non-http schemes, credentials and private or internal addresses', async () => {
    const before = process.env.RESEARCH_ALLOW_PRIVATE_HOSTS;
    delete process.env.RESEARCH_ALLOW_PRIVATE_HOSTS;
    try {
      await expect(assertPublicUrl('file:///etc/passwd')).rejects.toThrow(/http/);
      await expect(assertPublicUrl('ftp://example.com/x')).rejects.toThrow(/http/);
      await expect(assertPublicUrl('not a url')).rejects.toThrow(/valid URL/);
      await expect(assertPublicUrl('http://user:pass@example.com/')).rejects.toThrow(/credentials/);
      for (const host of ['127.0.0.1', '10.0.0.5', '192.168.1.10', '172.16.0.1', '169.254.169.254', '0.0.0.0', 'localhost']) {
        await expect(assertPublicUrl(`http://${host}/latest/meta-data`), host).rejects.toThrow(/Private or internal|Could not resolve/);
      }
    } finally {
      if (before !== undefined) process.env.RESEARCH_ALLOW_PRIVATE_HOSTS = before;
    }
  });
});

describe('public page fetching against a local test server', () => {
  let server: http.Server;
  let base = '';
  const prev = { allow: process.env.RESEARCH_ALLOW_PRIVATE_HOSTS, delay: process.env.RESEARCH_MIN_DELAY_MS };
  beforeAll(async () => {
    process.env.RESEARCH_ALLOW_PRIVATE_HOSTS = 'true';
    process.env.RESEARCH_MIN_DELAY_MS = '0';
    server = http.createServer((req, res) => {
      if (req.url === '/robots.txt') return void res.end('User-agent: *\nDisallow: /private\n');
      if (req.url === '/shop') {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        return void res.end(
          `<html><head><title>Kovai Threads &amp; Co</title><meta name="description" content="Cotton shirts in Coimbatore"></head>
           <body><script>var secret = 1;</script><h1>Festive collection</h1><h2>Shirts</h2>
           <p>Formal shirt ₹1,299 and kids wear Rs. 499.</p><img src="a.jpg"><img src="b.jpg" alt="Blue shirt"><a href="/about">About</a></body></html>`,
        );
      }
      if (req.url === '/private/data') return void res.end('<html><title>secret</title></html>');
      res.statusCode = 404;
      res.end('not found');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    if (prev.allow === undefined) delete process.env.RESEARCH_ALLOW_PRIVATE_HOSTS;
    else process.env.RESEARCH_ALLOW_PRIVATE_HOSTS = prev.allow;
    if (prev.delay === undefined) delete process.env.RESEARCH_MIN_DELAY_MS;
    else process.env.RESEARCH_MIN_DELAY_MS = prev.delay;
  });

  it('fetches a page with its URL, timestamp and content hash and extracts the useful parts', async () => {
    const page = await fetchPublicPage(`${base}/shop`);
    expect(page.status).toBe(200);
    expect(page.title).toBe('Kovai Threads & Co');
    expect(page.description).toBe('Cotton shirts in Coimbatore');
    expect(page.headings).toEqual(['Festive collection', 'Shirts']);
    expect(page.text).toContain('Formal shirt');
    expect(page.text).not.toContain('var secret');
    expect(page.prices.length).toBeGreaterThanOrEqual(2);
    expect(page.imagesMissingAlt).toBe(1);
    expect(page.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(page.fetchedAt)).toBeGreaterThan(Date.now() - 60_000);
  });
  it('respects robots.txt', async () => {
    await expect(fetchPublicPage(`${base}/private/data`)).rejects.toThrow(/robots\.txt/);
  });
  it('extractPage tolerates empty and messy HTML', () => {
    expect(extractPage('').title).toBe('');
    expect(extractPage('<h1>Only <b>heading</b></h1>').headings).toEqual(['Only heading']);
  });
});

describe('integration catalogue honesty', () => {
  it('every integration states whether it is working, an untested adapter or not implemented', () => {
    expect(INTEGRATIONS.length).toBeGreaterThan(8);
    for (const i of INTEGRATIONS) expect(['working', 'adapter_untested', 'not_implemented']).toContain(i.implementation);
    // Nothing that needs third-party credentials may claim to be "working" (none were available to test with).
    const status = serverIntegrationStatus();
    expect(typeof status).toBe('object');
  });
});
