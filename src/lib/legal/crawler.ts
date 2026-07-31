import { CrawledPage, CrawlProgress } from './types';
import TurndownService from 'turndown';
import { PDFParse } from 'pdf-parse';
import { CanvasFactory } from 'pdf-parse/worker';

const TARGET_DOMAIN = 'www.catribunal.org.uk';
const TARGET_ORIGIN = `https://${TARGET_DOMAIN}`;
const MAX_HTML_PAGES = 5000;
const MAX_PDFS = 20000;
const CRAWL_DELAY_MS = 500;
const REQUEST_TIMEOUT_MS = 30000;
const PDF_REQUEST_TIMEOUT_MS = 120000;
const PDF_MAX_SIZE_BYTES = 100 * 1024 * 1024; // 100MB max per PDF
const MAX_RETRIES = 3;

// Public-sector sites often sit behind a WAF that rejects obviously
// non-browser user agents, so present a browser-like UA that still identifies
// the tool. Run a test crawl first to confirm the site accepts it.
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 PerplexicaLegalResearch/1.0';

// Binary/asset extensions we never want to fetch (PDFs are handled separately)
const SKIP_EXTENSIONS =
  /\.(jpe?g|png|gif|svg|webp|ico|css|js|mjs|zip|gz|tar|mp3|mp4|avi|mov|wmv|doc|docx|xls|xlsx|ppt|pptx|rtf|xml|rss|atom|woff2?|ttf|eot)$/i;

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
});

turndown.remove(['script', 'style', 'nav', 'footer', 'noscript', 'iframe']);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeUrl(url: string, baseUrl: string): string | null {
  try {
    if (/^(mailto:|tel:|javascript:|#)/i.test(url.trim())) return null;

    const resolved = new URL(url, baseUrl);

    if (resolved.hostname.toLowerCase() !== TARGET_DOMAIN) return null;
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:')
      return null;

    resolved.protocol = 'https:';
    resolved.hash = '';

    // Listing pages (cases, judgments, documents) paginate via ?page=N. Every
    // other query parameter (filters, sorts, search text) creates an unbounded
    // URL space, so keep only an integer `page` param and drop the rest.
    const page = resolved.searchParams.get('page');
    resolved.search = '';
    if (page && /^\d+$/.test(page)) {
      resolved.searchParams.set('page', page);
    }

    if (
      !resolved.pathname.match(/\.\w+$/) &&
      !resolved.pathname.endsWith('/')
    ) {
      resolved.pathname += '/';
    }

    return resolved.toString();
  } catch {
    return null;
  }
}

// href attribute values are HTML-entity-encoded; without decoding, '&amp;'
// survives into the URL and query parameters get mangled names.
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&#x0*27;/gi, "'")
    .replace(/&#x2f;/gi, '/');
}

function extractLinks(html: string, baseUrl: string): string[] {
  // Only <a> tags: <link> heads carry stylesheets and Drupal /node/N
  // shortlinks that would duplicate every case page in the crawl.
  const linkRegex = /<a\s[^>]*?href\s*=\s*["']([^"']+)["']/gi;
  const links: string[] = [];
  let match;

  while ((match = linkRegex.exec(html)) !== null) {
    const normalized = normalizeUrl(decodeHtmlEntities(match[1]), baseUrl);
    if (normalized) {
      links.push(normalized);
    }
  }

  return [...new Set(links)];
}

function extractTitle(html: string): string {
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return titleMatch ? titleMatch[1].trim() : 'Untitled';
}

function extractMainContent(html: string): string {
  let content = html;

  content = content.replace(/<header[\s\S]*?<\/header>/gi, '');
  content = content.replace(/<nav[\s\S]*?<\/nav>/gi, '');
  content = content.replace(/<footer[\s\S]*?<\/footer>/gi, '');
  content = content.replace(/<script[\s\S]*?<\/script>/gi, '');
  content = content.replace(/<style[\s\S]*?<\/style>/gi, '');

  const mainMatch = content.match(/<main[\s\S]*?>([\s\S]*?)<\/main>/i);
  const articleMatch = content.match(/<article[\s\S]*?>([\s\S]*?)<\/article>/i);

  if (mainMatch) {
    content = mainMatch[1];
  } else if (articleMatch) {
    content = articleMatch[1];
  } else {
    const bodyMatch = content.match(/<body[\s\S]*?>([\s\S]*?)<\/body>/i);
    if (bodyMatch) {
      content = bodyMatch[1];
    }
  }

  return content;
}

type FetchedResource = {
  status: number;
  ok: boolean;
  contentType: string;
  body: Buffer;
};

const MAX_REDIRECTS = 5;

/**
 * Reads a response body as a stream, enforcing the size cap on actual bytes
 * received. Trusting the content-length header alone would let a chunked or
 * mislabeled response buffer without bound.
 */
async function readBodyCapped(
  response: Response,
  maxBytes: number,
): Promise<Buffer | null> {
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    return buf.length > maxBytes ? null : buf;
  }

  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let received = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.byteLength;
        if (received > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        parts.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(parts);
}

/**
 * Fetch with retry on transient failures (429/5xx/network errors), manual
 * redirect following so every hop is validated against the target domain
 * BEFORE it is requested, a streamed size-capped body read, and a timeout
 * that covers the full body read — clearing the abort timer as soon as
 * headers arrive would let a stalled body stream hang the crawl indefinitely.
 */
async function fetchWithRetry(
  url: string,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<FetchedResource | null> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let currentUrl = url;
      let response: Response | null = null;

      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        // Validate BEFORE requesting: with automatic redirects the request to
        // an off-domain target has already been made by the time it could be
        // checked.
        if (new URL(currentUrl).hostname.toLowerCase() !== TARGET_DOMAIN) {
          return null;
        }

        response = await fetch(currentUrl, {
          signal: controller.signal,
          headers: {
            'User-Agent': USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,application/pdf,*/*;q=0.8',
          },
          redirect: 'manual',
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location || hop === MAX_REDIRECTS) return null;
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }

        break;
      }

      if (!response) return null;

      if (response.status === 429 || response.status >= 500) {
        const retryAfter = parseInt(
          response.headers.get('retry-after') || '',
          10,
        );
        const backoffMs = !isNaN(retryAfter)
          ? retryAfter * 1000
          : 2000 * Math.pow(2, attempt);
        await sleep(Math.min(backoffMs, 30000));
        continue;
      }

      const body = await readBodyCapped(response, PDF_MAX_SIZE_BYTES);

      if (body === null) {
        console.log(`[Legal Crawler] Response exceeded size cap: ${url}`);
        return null;
      }

      return {
        status: response.status,
        ok: response.ok,
        contentType: response.headers.get('content-type') || '',
        body,
      };
    } catch (err) {
      if (attempt === MAX_RETRIES - 1) {
        console.error(`[Legal Crawler] Fetch failed for ${url}:`, err);
        return null;
      }
      await sleep(2000 * Math.pow(2, attempt));
    } finally {
      clearTimeout(timeout);
    }
  }

  return null;
}

/**
 * Minimal robots.txt support: collects Disallow path prefixes that apply to
 * either our UA token or the wildcard agent.
 */
async function fetchDisallowRules(): Promise<string[]> {
  try {
    const response = await fetchWithRetry(`${TARGET_ORIGIN}/robots.txt`);
    if (!response || !response.ok) return [];

    const text = response.body.toString('utf-8');
    const rules: string[] = [];
    let applies = false;

    for (const rawLine of text.split('\n')) {
      const line = rawLine.split('#')[0].trim();
      if (!line) continue;

      const [rawField, ...rest] = line.split(':');
      const field = rawField.trim().toLowerCase();
      const value = rest.join(':').trim();

      if (field === 'user-agent') {
        applies =
          value === '*' ||
          'perplexicalegalresearch'.includes(value.toLowerCase());
      } else if (field === 'disallow' && applies && value) {
        rules.push(value);
      }
    }

    return rules;
  } catch {
    return [];
  }
}

function isDisallowed(url: string, disallowRules: string[]): boolean {
  try {
    const path = new URL(url).pathname;
    return disallowRules.some((rule) => path.startsWith(rule));
  } catch {
    return false;
  }
}

async function parsePdfBuffer(
  url: string,
  buffer: Buffer,
): Promise<CrawledPage | null> {
  const parser = new PDFParse({
    data: buffer,
    CanvasFactory,
  });

  try {
    const pdfText = await parser.getText().then((res) => res.text);

    const urlPath = new URL(url).pathname;
    const fileName = urlPath.split('/').pop() || 'document';
    let title: string;
    try {
      title = decodeURIComponent(fileName)
        .replace(/\.pdf$/i, '')
        .replace(/[-_]+/g, ' ')
        .trim();
    } catch {
      title = fileName.replace(/\.pdf$/i, '');
    }

    return {
      url,
      title: title || 'Untitled document',
      content: pdfText,
      contentType: 'pdf',
      crawledAt: new Date().toISOString(),
      byteSize: buffer.length,
    };
  } catch (err) {
    console.error(`[Legal Crawler] Error parsing PDF ${url}:`, err);
    return null;
  } finally {
    // Frees pdf.js worker resources; leaking these across thousands of PDFs
    // exhausts memory in a long-lived process.
    await parser.destroy().catch(() => {});
  }
}

function readPdfBody(url: string, body: Buffer): Promise<CrawledPage | null> {
  if (body.length > PDF_MAX_SIZE_BYTES) {
    console.log(`[Legal Crawler] PDF too large (${body.length} bytes): ${url}`);
    return Promise.resolve(null);
  }

  return parsePdfBuffer(url, body);
}

export type CrawlHandlers = {
  /** Called once per successfully crawled page. The page is not retained by
   * the crawler afterwards, so the handler owns its lifecycle. */
  onPage: (page: CrawledPage) => Promise<void>;
  onProgress?: (progress: CrawlProgress) => void;
};

export type CrawlLimits = {
  maxHtmlPages?: number;
  maxPdfs?: number;
  delayMs?: number;
  /** Extra site-relative paths to seed the queue with, alongside the
   * homepage. A bounded test crawl uses these to reach document-bearing
   * listing pages without first walking the whole site. */
  seedPaths?: string[];
};

export const DEFAULT_SEED_PATHS = ['/judgments', '/cases', '/documents'];

/**
 * Breadth-first crawl of the target site. HTML pages are crawled first while
 * PDF links are collected; all discovered PDFs are then fetched and parsed.
 * Pages are streamed to `handlers.onPage` one at a time so the full site text
 * is never held in memory.
 */
export async function crawlSite(
  handlers: CrawlHandlers,
  limits: CrawlLimits = {},
): Promise<void> {
  const maxHtmlPages = limits.maxHtmlPages ?? MAX_HTML_PAGES;
  const maxPdfs = limits.maxPdfs ?? MAX_PDFS;
  const delayMs = limits.delayMs ?? CRAWL_DELAY_MS;

  const startUrl = TARGET_ORIGIN + '/';
  const seedUrls = [
    startUrl,
    ...(limits.seedPaths ?? DEFAULT_SEED_PATHS)
      .map((p) => normalizeUrl(p, TARGET_ORIGIN))
      .filter((u): u is string => u !== null),
  ];

  // Everything ever queued or visited; guards both queue growth and re-visits.
  const enqueued = new Set<string>(seedUrls);
  const queue: string[] = [...enqueued];
  const pdfUrls = new Set<string>();

  const progress: CrawlProgress = {
    status: 'crawling',
    pagesDiscovered: seedUrls.length,
    pagesCrawled: 0,
    pdfsDiscovered: 0,
    pdfsCrawled: 0,
    chunksIndexed: 0,
    errors: [],
    startedAt: new Date().toISOString(),
    completedAt: null,
    updatedAt: new Date().toISOString(),
    currentUrl: null,
  };

  const emitProgress = () => {
    progress.updatedAt = new Date().toISOString();
    handlers.onProgress?.(progress);
  };

  // Cap recorded errors so a systemic failure (site down, WAF block) doesn't
  // grow the progress file without bound over thousands of URLs.
  const MAX_RECORDED_ERRORS = 500;
  let droppedErrorCount = 0;
  const recordError = (message: string) => {
    if (progress.errors.length < MAX_RECORDED_ERRORS) {
      progress.errors.push(message);
    } else {
      droppedErrorCount++;
      progress.errors[MAX_RECORDED_ERRORS - 1] =
        `...and ${droppedErrorCount + 1} further errors (truncated)`;
    }
  };

  const disallowRules = await fetchDisallowRules();
  if (disallowRules.length > 0) {
    console.log(
      `[Legal Crawler] robots.txt: honoring ${disallowRules.length} disallow rule(s)`,
    );
  }

  emitProgress();

  const enqueueLink = (link: string) => {
    if (enqueued.has(link) || isDisallowed(link, disallowRules)) return;

    if (link.toLowerCase().split('?')[0].endsWith('.pdf')) {
      enqueued.add(link);
      pdfUrls.add(link);
    } else if (!SKIP_EXTENSIONS.test(link.split('?')[0])) {
      enqueued.add(link);
      queue.push(link);
    }
  };

  // Phase 1: crawl HTML pages breadth-first, collecting PDF links
  let htmlCrawled = 0;

  while (queue.length > 0 && htmlCrawled < maxHtmlPages) {
    const url = queue.shift()!;

    progress.currentUrl = url;
    emitProgress();

    const response = await fetchWithRetry(url);
    htmlCrawled++;

    if (!response) {
      recordError(`Fetch failed: ${url}`);
      emitProgress();
      continue;
    }

    if (!response.ok) {
      recordError(`HTTP ${response.status}: ${url}`);
      emitProgress();
      continue;
    }

    try {
      if (response.contentType.includes('application/pdf')) {
        // A non-.pdf URL served PDF content
        const page = await readPdfBody(url, response.body);
        if (page && page.content.trim().length > 50) {
          await handlers.onPage(page);
          progress.pdfsCrawled++;
        }
      } else if (response.contentType.includes('text/html')) {
        const html = response.body.toString('utf-8');
        const title = extractTitle(html);
        const markdown = turndown.turndown(extractMainContent(html));

        for (const link of extractLinks(html, url)) {
          enqueueLink(link);
        }

        if (markdown.trim().length > 50) {
          await handlers.onPage({
            url,
            title,
            content: markdown,
            contentType: 'html',
            crawledAt: new Date().toISOString(),
            byteSize: Buffer.byteLength(markdown),
          });
        }

        progress.pagesCrawled++;
      }
    } catch (err) {
      console.error(`[Legal Crawler] Error processing ${url}:`, err);
      recordError(`Processing failed: ${url}`);
    }

    progress.pagesDiscovered = enqueued.size - pdfUrls.size;
    progress.pdfsDiscovered = pdfUrls.size;
    emitProgress();

    await sleep(delayMs);
  }

  if (queue.length > 0) {
    recordError(
      `HTML page budget (${maxHtmlPages}) reached with ${queue.length} pages still queued`,
    );
  }

  // Phase 2: fetch and parse all discovered PDFs
  console.log(`[Legal Crawler] Crawling ${pdfUrls.size} discovered PDFs...`);

  let pdfsProcessed = 0;

  for (const pdfUrl of pdfUrls) {
    if (pdfsProcessed >= maxPdfs) {
      recordError(
        `PDF budget (${maxPdfs}) reached with ${pdfUrls.size - pdfsProcessed} PDFs skipped`,
      );
      break;
    }
    pdfsProcessed++;

    progress.currentUrl = pdfUrl;
    emitProgress();

    try {
      const response = await fetchWithRetry(pdfUrl, PDF_REQUEST_TIMEOUT_MS);

      if (!response || !response.ok) {
        recordError(
          `PDF fetch failed (${response ? `HTTP ${response.status}` : 'network'}): ${pdfUrl}`,
        );
      } else {
        const page = await readPdfBody(pdfUrl, response.body);

        if (page && page.content.trim().length > 50) {
          await handlers.onPage(page);
          progress.pdfsCrawled++;
        } else {
          recordError(
            `No extractable text in PDF (may be a scanned/image document): ${pdfUrl}`,
          );
        }
      }
    } catch (err) {
      console.error(`[Legal Crawler] Error processing PDF ${pdfUrl}:`, err);
      recordError(`PDF processing failed: ${pdfUrl}`);
    }

    emitProgress();
    await sleep(delayMs);
  }

  progress.currentUrl = null;
  emitProgress();

  console.log(
    `[Legal Crawler] Crawl complete: ${progress.pagesCrawled} HTML pages, ${progress.pdfsCrawled} PDFs`,
  );
}
