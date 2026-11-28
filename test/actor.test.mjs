import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { parseFeedXml, matchesKeywords, runMonitor } from '../src/main.js';

test('parses RSS 2.0 and Atom XML, applies keyword filters, and deduplicates seen items', async () => {
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/xml');
    if (req.url === '/rss.xml') {
      res.end(`<rss><channel>
        <item><title>Remote Node.js Engineer</title><link>https://jobs.test/1</link><guid>j1</guid><description>Build APIs</description></item>
        <item><title>Unpaid Intern Role</title><link>https://jobs.test/2</link><guid>j2</guid><description>Node.js internship</description></item>
      </channel></rss>`);
    } else {
      res.end(`<feed><entry><title>Shopify Dev Contract</title><id>a1</id><link href="https://jobs.test/a1"/><summary>Remote contract</summary></entry></feed>`);
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const mem = new Map();
  const deps = {
    kvs: { getValue: async (k) => mem.get(k), setValue: async (k, v) => mem.set(k, v) },
    validatePublicUrl: async (u) => ({ valid: true, url: u, hostname: 'jobs.test' }),
    fetchText: async (u) => {
      const p = new URL(u).pathname;
      const r = await fetch(`http://127.0.0.1:${port}${p}`);
      return { ok: r.ok, status: r.status, text: await r.text() };
    },
    pushData: async () => ({ chargedCount: 1 }),
  };

  try {
    const r1 = await runMonitor({
      feedUrls: ['https://jobs.test/rss.xml', 'https://jobs.test/atom.xml'],
      includeKeywords: ['Node.js', 'Shopify'],
      excludeKeywords: ['Unpaid'],
    }, deps);
    assert.equal(r1.pushed.length, 2);
    assert.equal(r1.pushed[0].id, 'j1');
    assert.equal(r1.pushed[1].id, 'a1');

    // Second run deduplicates seen IDs cleanly
    const r2 = await runMonitor({
      feedUrls: ['https://jobs.test/rss.xml', 'https://jobs.test/atom.xml'],
      includeKeywords: ['Node.js', 'Shopify'],
      excludeKeywords: ['Unpaid'],
    }, deps);
    assert.equal(r2.pushed.length, 0);
    assert.equal(parseFeedXml('<rss><channel><item><title>T</title><guid>1</guid></item></channel></rss>').length, 1);
    assert.equal(matchesKeywords({ title: 'Node Dev', summary: '' }, ['node'], []), true);

    // Owner/free run with chargedCount === 0 and eventChargeLimitReached === false must NOT abort
    const r3 = await runMonitor(
      { feedUrls: ['https://jobs.test/rss.xml'] },
      {
        ...deps,
        kvs: { getValue: async () => undefined, setValue: async () => {} },
        pushData: async () => ({ chargedCount: 0, eventChargeLimitReached: false }),
      }
    );
    assert.equal(r3.pushed.length, 2);

    // PPE budget stop when eventChargeLimitReached === true
    let count4 = 0;
    const r4 = await runMonitor(
      { feedUrls: ['https://jobs.test/rss.xml'] },
      {
        ...deps,
        kvs: { getValue: async () => undefined, setValue: async () => {} },
        pushData: async () => (++count4 > 1 ? { chargedCount: 0, eventChargeLimitReached: true } : { chargedCount: 1, eventChargeLimitReached: false }),
      }
    );
    assert.equal(r4.pushed.length, 1);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
