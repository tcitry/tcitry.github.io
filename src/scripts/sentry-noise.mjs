/** Errors the site cannot fix: third-party scripts, flaky networks, corrupted deliveries. */

const SITE_HOST = 'yindongliang.com';
const AD_HOST = /(?:^|\.)(?:googlesyndication\.com|doubleclick\.net|googleadservices\.com|googletagservices\.com|adtrafficquality\.google)$/i;
const ANALYTICS_HOST = /(?:^|\.)(?:google-analytics\.com|googletagmanager\.com|analytics\.google\.com)$/i;
const GSI_HOST = /(?:^|\.)accounts\.google\.com$/i;
const NETWORK_FAILURE = /^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?)(?: \(.+\))?$/;
const NETWORK_FAILURE_TARGET = /^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?) \((.+)\)$/;
// Path-only frames. An absolute URL on this site is not Google's script.
const GA_SCRIPT_PATH = /^\/(?:gtag\/js|gtm\.js|analytics\.js)$/;
const EXTENSION_PROTOCOL = /^(?:chrome-extension|moz-extension|safari-web-extension):/i;
// Sentry's minified `wrap` listener. A readable site handler such as `onreadystatechange` stays put.
const SENTRY_XHR_LISTENER = /^XMLHttpRequest\.[A-Za-z_$][A-Za-z0-9_$]{0,2}$/;

/**
 * @param {{
 *   exception?: {values?: Array<{type?: string, value?: string, mechanism?: {type?: string, handled?: boolean},
 *     stacktrace?: {frames?: Array<{filename?: string, abs_path?: string, function?: string, lineno?: number, colno?: number,
 *       context_line?: string, pre_context?: string[], post_context?: string[]}>}}>},
 *   tags?: Record<string, unknown>,
 * }} event
 */
export function isThirdPartyNoise(event) {
  const values = event.exception?.values;
  const exception = values?.[values.length - 1];
  if (!exception) return false;
  const frames = exception.stacktrace?.frames ?? [];
  const thrownAt = frames[frames.length - 1];
  const source = frameSource(thrownAt);

  // Google Ads scripts injected by extensions or ad slots, e.g. `Error: int64` in rum_fy2021.js.
  if (isAdScript(source)) return true;

  // Google Identity Services (`/gsi/client`). A path-only frame resolves to this
  // site, and Sentry's XHR Proxy can occupy the last frames of the page chunk.
  if (isGsiClient(source) || isGsiClient(sourceUnderSentryXhrWrappers(frames))) return true;

  // The search panel already shows a retry when its recent-updates request drops.
  if (event.tags?.feature === 'search' && event.tags?.operation === 'recent_load'
    && exception.type === 'TypeError' && NETWORK_FAILURE.test(exception.value ?? '')) return true;

  // gtag/GA collect fails when a browser or extension blocks analytics. The parenthetical
  // host is the request target. A bare failure is dropped only after Sentry's page-chunk
  // fetch wrapper and extension fetch wrappers peel back to the gtag script itself.
  if (isAnalyticsCollectNoise(exception, frames)) return true;

  // A valid hashed chunk that fails at its first bytes was altered in transit
  // (proxy, extension, broken cache). A real build error fails on every client.
  return exception.type === 'SyntaxError'
    && exception.value === 'Invalid or unexpected token'
    && exception.mechanism?.type === 'auto.browser.global_handlers.onerror'
    && frames.length === 1
    && thrownAt?.lineno === 1 && (thrownAt.colno ?? 0) <= 2
    && isSiteChunk(source);
}

/** @param {{abs_path?: string, filename?: string} | undefined} frame */
function frameSource(frame) {
  return frame?.abs_path ?? frame?.filename;
}

/**
 * Trailing `Object.apply` + `XMLHttpRequest.<minified>` frames are Sentry's
 * XHR proxy and wrapped listener inside `/_astro/page.*.js`, not the script that threw.
 * @param {Array<{filename?: string, abs_path?: string, function?: string}>} frames
 */
function sourceUnderSentryXhrWrappers(frames) {
  let index = frames.length - 1;
  let sawProxy = false;
  let sawListener = false;
  while (index >= 0 && isSentryXhrWrapper(frames[index])) {
    if (frames[index].function === 'Object.apply') sawProxy = true;
    else sawListener = true;
    index -= 1;
  }
  if (!sawProxy || !sawListener) return undefined;
  return frameSource(frames[index]);
}

/** @param {{filename?: string, abs_path?: string, function?: string} | undefined} frame */
function isSentryXhrWrapper(frame) {
  const name = frame?.function;
  if (name !== 'Object.apply' && (typeof name !== 'string' || !SENTRY_XHR_LISTENER.test(name))) return false;
  return isSitePageChunk(frameSource(frame));
}

/** @param {string | undefined} filename */
function scriptURL(filename) {
  if (!filename) return null;
  try {
    return new URL(filename, `https://${SITE_HOST}`);
  } catch {
    return null;
  }
}

/** @param {string | undefined} filename */
function isAdScript(filename) {
  const url = scriptURL(filename);
  return Boolean(url && AD_HOST.test(url.hostname));
}

/** @param {string | undefined} filename */
function isGsiClient(filename) {
  if (!filename) return false;
  // Path-only `/gsi/client` resolves to this site and would fail a hostname check.
  if (!filename.includes('://') && !filename.startsWith('//') && filename.split(/[?#]/, 1)[0] === '/gsi/client') {
    return true;
  }
  const url = scriptURL(filename);
  return Boolean(url && GSI_HOST.test(url.hostname) && url.pathname === '/gsi/client');
}

/** @param {string | undefined} filename */
function isSiteChunk(filename) {
  const url = scriptURL(filename);
  return Boolean(url && url.hostname === SITE_HOST && url.pathname.startsWith('/_astro/') && url.pathname.endsWith('.js'));
}

/** @param {string | undefined} filename */
function isSitePageChunk(filename) {
  const url = scriptURL(filename);
  return Boolean(url && url.hostname === SITE_HOST && /^\/_astro\/page(?:\.[A-Za-z0-9_-]+)?\.js$/.test(url.pathname));
}

/**
 * @param {{type?: string, value?: string}} exception
 * @param {Array<{filename?: string, abs_path?: string, function?: string, context_line?: string, pre_context?: string[], post_context?: string[]}>} frames
 */
function isAnalyticsCollectNoise(exception, frames) {
  if (exception.type !== 'TypeError' || !NETWORK_FAILURE.test(exception.value ?? '')) return false;
  const host = networkFailureHost(exception.value ?? '');
  // A named target that is not analytics or ads stays, including this site.
  if (host !== undefined) return isAnalyticsOrAdHost(host);
  return isGtagOrGaScript(sourceUnderFetchWrappers(frames));
}

/** @param {string} message @returns {string | undefined} hostname, '' when the parenthetical is not a host, undefined when absent */
function networkFailureHost(message) {
  const match = NETWORK_FAILURE_TARGET.exec(message);
  if (!match) return undefined;
  return hostnameFromFailureTarget(match[1]) ?? '';
}

/** @param {string} target */
function hostnameFromFailureTarget(target) {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const candidate = trimmed.includes('://') || trimmed.startsWith('//') ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    const bareHost = !trimmed.includes('://') && !trimmed.startsWith('//');
    if (bareHost && (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== ''))) {
      return undefined;
    }
    return url.hostname || undefined;
  } catch {
    return undefined;
  }
}

/** @param {string} hostname */
function isAnalyticsOrAdHost(hostname) {
  return Boolean(hostname) && (AD_HOST.test(hostname) || ANALYTICS_HOST.test(hostname));
}

/**
 * Trailing unnamed page-chunk frames are Sentry's fetch `fill` only when their source
 * context shows it (`Yt(\`fetch\`` … `t.apply`). Extension protocols outside that wrapper
 * are the browser's fetch hook. A named site function is left in place.
 * @param {Array<{filename?: string, abs_path?: string, function?: string, context_line?: string, pre_context?: string[], post_context?: string[]}>} frames
 */
function sourceUnderFetchWrappers(frames) {
  let index = frames.length - 1;
  while (index >= 0 && (isExtensionFetchWrapper(frames[index]) || isSentryFetchInstrumentation(frames[index]))) {
    index -= 1;
  }
  return frameSource(frames[index]);
}

/** @param {{filename?: string, abs_path?: string, function?: string, context_line?: string, pre_context?: string[], post_context?: string[]} | undefined} frame */
function isSentryFetchInstrumentation(frame) {
  if (!isSitePageChunk(frameSource(frame))) return false;
  const name = frame?.function;
  if (typeof name === 'string' && name !== '' && name !== '?' && name !== '<anonymous>') return false;
  const context = frameContextText(frame);
  // No source context: an unnamed page frame may be site code. Report it.
  if (!context) return false;
  return /['"`]fetch['"`]/.test(context) && /\.apply\s*\(/.test(context);
}

/** @param {{context_line?: string, pre_context?: string[], post_context?: string[]} | undefined} frame */
function frameContextText(frame) {
  const lines = [];
  if (Array.isArray(frame?.pre_context)) lines.push(...frame.pre_context);
  if (typeof frame?.context_line === 'string') lines.push(frame.context_line);
  if (Array.isArray(frame?.post_context)) lines.push(...frame.post_context);
  const text = lines.filter(line => typeof line === 'string').join('\n');
  return text || undefined;
}

/** @param {{filename?: string, abs_path?: string} | undefined} frame */
function isExtensionFetchWrapper(frame) {
  const source = frameSource(frame);
  return typeof source === 'string' && EXTENSION_PROTOCOL.test(source);
}

/** @param {string | undefined} filename */
function isGtagOrGaScript(filename) {
  if (!filename) return false;
  const path = filename.split(/[?#]/, 1)[0];
  if (!filename.includes('://') && !filename.startsWith('//') && GA_SCRIPT_PATH.test(path)) return true;
  const url = scriptURL(filename);
  // `/gtag/js` is a path segment, not a `*.js` filename.
  return Boolean(url && ANALYTICS_HOST.test(url.hostname) && (url.pathname.endsWith('.js') || url.pathname === '/gtag/js'));
}
