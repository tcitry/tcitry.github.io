// Compare static/search/AI-Search outputs between a split build and a unified
// single-Worker build from the same pinned site and content commits.
// Usage: node scripts/rehearsal/compare-unified-output.mjs --split-dir <dir> --unified-dir <dir>
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { assertCloudflareScript } from '../verify-deployment.mjs';

const args = process.argv.slice(2);
function flag(name) {
  const index = args.indexOf(name);
  if (index === -1 || !args[index + 1]) throw new Error(`Missing required argument: ${name}`);
  return args[index + 1];
}

const splitDir = flag('--split-dir');
const unifiedDir = flag('--unified-dir');
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

async function walk(rootDir, current = rootDir, out = new Map()) {
  let entries;
  try { entries = await readdir(current, { withFileTypes: true }); }
  catch (error) {
    if (error?.code === 'ENOENT') return out;
    throw error;
  }
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      await walk(rootDir, full, out);
    } else if (entry.isFile()) {
      const rel = relative(rootDir, full).replaceAll('\\', '/');
      out.set(rel, full);
    }
  }
  return out;
}

function normalizeHtmlUid(buffer) {
  // Astro generates a fresh random base-62 `uid` attribute per build for each
  // `<astro-island>`. Normalize only that exact attribute while keeping every
  // other byte strictly compared.
  const text = buffer.toString('utf8');
  let count = 0;
  const normalized = text.replace(/<astro-island uid="[A-Za-z0-9_-]+"/g, () => {
    count++;
    return '<astro-island uid="NORMALIZED"';
  });
  return { normalized, count };
}

function normalizeJsonDiff(rel, aBuf, bBuf) {
  // Keep non-HTML byte comparisons strict.
  return aBuf.equals(bBuf) ? null : `${rel}: byte mismatch (${aBuf.length} vs ${bBuf.length})`;
}

const privatePatterns = [
  /PRIVATE_HISTORY_TOOL_RESULT/,
  /consultation_threads/,
  /consultation_messages/,
  /assistant_conversations/,
  /email_preferences/,
  /unsubscribe_token/,
  /pk_live_[A-Za-z0-9]+/,
  /sk_live_[A-Za-z0-9]+/,
];

async function main() {
  const splitDist = await walk(join(splitDir, 'dist'));
  const unifiedDist = await walk(join(unifiedDir, 'dist'));
  assert.ok(splitDist.size > 0, 'Split dist directory is empty');
  assert.ok(unifiedDist.size > 0, 'Unified dist directory is empty');

  const diffs = [];
  for (const key of splitDist.keys()) {
    if (!unifiedDist.has(key)) diffs.push(`missing in unified: dist/${key}`);
  }
  for (const key of unifiedDist.keys()) {
    if (!splitDist.has(key)) diffs.push(`extra in unified: dist/${key}`);
  }

  let htmlCount = 0;
  let normalizedIslandUids = 0;
  let jsCount = 0;
  let mdCount = 0;
  let feedCount = 0;
  let sitemapCount = 0;
  let pagefindCount = 0;
  let canonicalCount = 0;
  const leakHits = [];
  const convexHits = [];

  for (const [rel, splitPath] of splitDist.entries()) {
    const unifiedPath = unifiedDist.get(rel);
    if (!unifiedPath) continue;
    const [aBuf, bBuf] = await Promise.all([readFile(splitPath), readFile(unifiedPath)]);
    if (rel.endsWith('.html')) {
      htmlCount++;
      const html = bBuf.toString('utf8');
      if (/<link[^>]+rel=["']canonical["']/i.test(html)) canonicalCount++;
    }
    if (rel.endsWith('.js') || rel.endsWith('.mjs')) {
      jsCount++;
      const code = bBuf.toString('utf8');
      assertCloudflareScript(code, rel);
      if (/(?:convex\.cloud|@convex-dev|PUBLIC_CONVEX_URL)/.test(code)) convexHits.push(rel);
    }
    if (rel.endsWith('.md') || rel === 'llms.txt' || rel === 'llms-full.txt') mdCount++;
    if (/(?:^|\/)(?:rss|feed|index)\.xml$/i.test(rel)) feedCount++;
    if (/sitemap.*\.xml$/i.test(rel)) sitemapCount++;
    if (rel.startsWith('pagefind/')) pagefindCount++;

    if (rel.endsWith('.html') || rel.endsWith('.json') || rel.endsWith('.xml') || rel.endsWith('.txt') || rel.endsWith('.md')) {
      const text = bBuf.toString('utf8');
      for (const pattern of privatePatterns) {
        if (pattern.test(text)) leakHits.push(`${rel}:${pattern.source}`);
      }
    }

    if (!aBuf.equals(bBuf)) {
      if (rel.endsWith('.html')) {
        const aNorm = normalizeHtmlUid(aBuf);
        const bNorm = normalizeHtmlUid(bBuf);
        if (aNorm.normalized === bNorm.normalized) {
          normalizedIslandUids += aNorm.count;
          continue;
        }
      }
      diffs.push(normalizeJsonDiff(`dist/${rel}`, aBuf, bBuf));
    }
  }

  for (const required of ['route-redirects.json', 'route-retirements.json', 'robots.txt', 'blog-release.json']) {
    assert.ok(unifiedDist.has(required), `Missing required unified output: dist/${required}`);
  }
  const splitRedirects = JSON.parse(await readFile(splitDist.get('route-redirects.json'), 'utf8'));
  const unifiedRedirects = JSON.parse(await readFile(unifiedDist.get('route-redirects.json'), 'utf8'));
  const splitRetirements = JSON.parse(await readFile(splitDist.get('route-retirements.json'), 'utf8'));
  const unifiedRetirements = JSON.parse(await readFile(unifiedDist.get('route-retirements.json'), 'utf8'));
  const splitRelease = JSON.parse(await readFile(splitDist.get('blog-release.json'), 'utf8'));
  const unifiedRelease = JSON.parse(await readFile(unifiedDist.get('blog-release.json'), 'utf8'));

  const splitAi = await walk(join(splitDir, '.generated/ai-search'));
  const unifiedAi = await walk(join(unifiedDir, '.generated/ai-search'));
  const aiDiffs = [];
  for (const key of splitAi.keys()) {
    if (!unifiedAi.has(key)) aiDiffs.push(`missing in unified: ai-search/${key}`);
  }
  for (const key of unifiedAi.keys()) {
    if (!splitAi.has(key)) aiDiffs.push(`extra in unified: ai-search/${key}`);
  }
  for (const [rel, splitPath] of splitAi.entries()) {
    const unifiedPath = unifiedAi.get(rel);
    if (!unifiedPath) continue;
    const [aBuf, bBuf] = await Promise.all([readFile(splitPath), readFile(unifiedPath)]);
    if (!aBuf.equals(bBuf)) aiDiffs.push(`ai-search/${rel}: byte mismatch`);
  }

  const splitRefPath = splitAi.get('references.json');
  const unifiedRefPath = unifiedAi.get('references.json');
  let referencesDigest = null;
  if (splitRefPath && unifiedRefPath) {
    const [aRef, bRef] = await Promise.all([readFile(splitRefPath), readFile(unifiedRefPath)]);
    if (!aRef.equals(bRef)) aiDiffs.push('references.json: byte mismatch');
    referencesDigest = sha256(bRef);
  }

  const summary = {
    ok: diffs.length === 0 && aiDiffs.length === 0 && leakHits.length === 0 && convexHits.length === 0
      && splitRelease.corpusHash === unifiedRelease.corpusHash
      && splitRelease.contentCommit === unifiedRelease.contentCommit,
    splitFiles: splitDist.size,
    unifiedFiles: unifiedDist.size,
    htmlPages: htmlCount,
    normalizedIslandUids,
    canonicalPages: canonicalCount,
    jsAssets: jsCount,
    markdownAndLlmsAssets: mdCount,
    feeds: feedCount,
    sitemaps: sitemapCount,
    pagefindFiles: pagefindCount,
    redirectCount: Object.keys(unifiedRedirects).length,
    retirementCount: Object.keys(unifiedRetirements).length,
    redirectsMatch: Object.keys(splitRedirects).length === Object.keys(unifiedRedirects).length,
    retirementsMatch: Object.keys(splitRetirements).length === Object.keys(unifiedRetirements).length,
    aiSearchFiles: unifiedAi.size,
    corpusHash: unifiedRelease.corpusHash,
    corpusHashMatch: splitRelease.corpusHash === unifiedRelease.corpusHash,
    contentCommit: unifiedRelease.contentCommit,
    referencesDigest,
    diffs: diffs.filter(Boolean).slice(0, 50),
    diffCount: diffs.filter(Boolean).length,
    aiDiffs: aiDiffs.slice(0, 50),
    aiDiffCount: aiDiffs.length,
    leakHits: leakHits.slice(0, 20),
    convexHits: convexHits.slice(0, 20),
  };

  // Sanity check that robots.txt was non-empty
  assert.ok((await stat(unifiedDist.get('robots.txt'))).size > 0, 'robots.txt is empty');
  console.log(JSON.stringify(summary));
  if (!summary.ok) process.exitCode = 1;
}

main().catch(error => {
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
});
