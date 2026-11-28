import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validatePublicUrl } from './url-guard.js';

const EVENT_NAME = 'matched-item';

const stripCdataAndTags = (s) => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'")
  .replace(/\s+/g, ' ')
  .trim();

function tagText(block, tag) {
  const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? stripCdataAndTags(m[1]) : '';
}

export function parseFeedXml(xml) {
  const items = [];
  const src = String(xml || '');
  for (const m of src.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const b = m[1];
    const link = tagText(b, 'link');
    const guid = tagText(b, 'guid') || link;
    items.push({
      id: guid,
      title: tagText(b, 'title'),
      link,
      publishedAt: tagText(b, 'pubDate'),
      summary: tagText(b, 'description').slice(0, 500),
    });
  }
  if (!items.length) {
    for (const m of src.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
      const b = m[1];
      const hrefM = b.match(/<link\b[^>]+href=["']([^"']+)["']/i);
      const link = hrefM ? hrefM[1].trim() : tagText(b, 'link');
      const id = tagText(b, 'id') || link;
      items.push({
        id,
        title: tagText(b, 'title'),
        link,
        publishedAt: tagText(b, 'updated') || tagText(b, 'published'),
        summary: (tagText(b, 'summary') || tagText(b, 'content')).slice(0, 500),
      });
    }
  }
  return items.filter((it) => it.id || it.title || it.link);
}

export function matchesKeywords(item, includeKeywords, excludeKeywords) {
  const hay = `${item.title} ${item.summary}`.toLowerCase();
  const inc = (includeKeywords || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
  const exc = (excludeKeywords || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
  if (exc.some((k) => hay.includes(k))) return false;
  if (inc.length && !inc.some((k) => hay.includes(k))) return false;
  return true;
}

async function defaultFetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'RssKeywordMonitor/1.0' }, signal: AbortSignal.timeout(15000) });
  return { ok: res.ok, status: res.status, text: await res.text() };
}

export async function runMonitor(rawInput, deps = {}) {
  const src = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const feeds = Array.isArray(src.feedUrls) ? src.feedUrls : [];
  const includeKeywords = Array.isArray(src.includeKeywords) ? src.includeKeywords : [];
  const excludeKeywords = Array.isArray(src.excludeKeywords) ? src.excludeKeywords : [];
  const maxItems = Math.max(1, Math.min(500, Number(src.maxItemsPerFeed) || 100));

  const validateUrl = deps.validatePublicUrl || validatePublicUrl;
  const fetchText = deps.fetchText || defaultFetchText;
  const kvs = deps.kvs || { getValue: async () => undefined, setValue: async () => {} };
  const pushData = deps.pushData || (async () => ({ chargedCount: 1 }));
  const setValue = deps.setValue || (async () => {});

  const pushed = [];
  const summaries = [];

  for (const rawUrl of feeds) {
    const g = await validateUrl(rawUrl);
    if (!g.valid) { summaries.push({ url: rawUrl, skipped: true, reason: g.reason }); continue; }

    const snapKey = `rss_${crypto.createHash('sha256').update(g.url).digest('hex').slice(0, 16)}`;
    const seenArr = (await kvs.getValue(snapKey)) || [];
    const seen = new Set(Array.isArray(seenArr) ? seenArr : []);

    const fr = await fetchText(g.url);
    if (!fr.ok) { summaries.push({ url: g.url, error: `HTTP ${fr.status}` }); continue; }

    const parsed = parseFeedXml(fr.text).slice(0, maxItems);
    let pushedCount = 0;

    for (const item of parsed) {
      const key = item.id || item.link || item.title;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (!matchesKeywords(item, includeKeywords, excludeKeywords)) continue;

      const out = { feedUrl: g.url, domain: g.hostname, ...item, matchedAt: new Date().toISOString() };
      const cr = await pushData(out, EVENT_NAME);
      const chargeLimitHit = Boolean(
        cr && (
          cr.eventChargeLimitReached === true ||
          (!('eventChargeLimitReached' in cr) && 'chargedCount' in cr && cr.chargedCount === 0)
        )
      );
      if (chargeLimitHit) break;
      pushed.push(out);
      pushedCount++;
    }

    await kvs.setValue(snapKey, [...seen].slice(-2000));
    summaries.push({ url: g.url, scanned: parsed.length, pushedCount });
  }

  const output = { pushedEvents: pushed.length, feeds: summaries };
  await setValue('OUTPUT', output);
  console.log(JSON.stringify(output));
  return { output, pushed };
}

async function runCli() {
  const { Actor } = await import('apify');
  await Actor.init();
  try {
    const input = await Actor.getInput();
    const kvs = await Actor.openKeyValueStore();
    const res = await runMonitor(input, {
      kvs,
      pushData: (item, ev) => Actor.pushData(item, ev),
      setValue: (k, v) => Actor.setValue(k, v),
    });
    Actor.log.info('Run summary', res.output);
    await Actor.exit();
  } catch (err) {
    Actor.log.error('Actor failed', { error: err?.message || String(err) });
    await Actor.fail(err?.message || String(err));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli().catch((e) => { console.error(e); process.exitCode = 1; });
}
