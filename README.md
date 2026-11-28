# RSS Job and Feed Keyword Monitor

Apify Store Pay-Per-Event actor that parses public RSS 2.0 and Atom XML feeds, filters entries by include and exclude keywords, and deduplicates seen items in the Key-Value Store.

## What it does

- Reads public HTTPS RSS and Atom feeds with SSRF protection.
- Applies case-insensitive `includeKeywords` and `excludeKeywords` filters.
- Stores previously seen entry IDs in Key-Value Store and pushes new matches under `matched-item`.

## Local test

```bash
node --test test/actor.test.mjs
```
