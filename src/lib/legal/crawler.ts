import { CrawledPage, CrawlProgress } from './types';
import TurndownService from 'turndown';
import { PDFParse } from 'pdf-parse';
import { CanvasFactory } from 'pdf-parse/worker';

const TARGET_DOMAIN = 'www.catribunal.org.uk';
const TARGET_ORIGIN = `https://${TARGET_DOMAIN}`;
const MAX_PAGES = 5000;
const CRAWL_DELAY_MS = 500;
const REQUEST_TIMEOUT_MS = 30000;
const PDF_MAX_SIZE_BYTES = 100 * 1024 * 1024; // 100MB max per PDF

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
});

// Remove scripts, styles, nav, footer from HTML before conversion
turndown.remove(['script', 'style', 'nav', 'footer', 'noscript', 'iframe']);

function normalizeUrl(url: string, baseUrl: string): string | null {
  try {
    const resolved = new URL(url, baseUrl);

    // Only allow same domain
    if (resolved.hostname !== TARGET_DOMAIN) {
      return null;
    }

    // Remove fragment
    resolved.hash = '';

    // Normalize trailing slash for non-file URLs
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

function extractLinks(html: string, baseUrl: string): string[] {
  const linkRegex = /href\s*=\s*["']([^"']+)["']/gi;
  const links: string[] = [];
  let match;

  while ((match = linkRegex.exec(html)) !== null) {
    const normalized = normalizeUrl(match[1], baseUrl);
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
  // Try to extract main content area, falling back to body
  let content = html;

  // Remove header/nav/footer if present
  content = content.replace(
    /<header[\s\S]*?<\/header>/gi,
    '',
  );
  content = content.replace(/<nav[\s\S]*?<\/nav>/gi, '');
  content = content.replace(
    /<footer[\s\S]*?<\/footer>/gi,
    '',
  );
  content = content.replace(
    /<script[\s\S]*?<\/script>/gi,
    '',
  );
  content = content.replace(
    /<style[\s\S]*?<\/style>/gi,
    '',
  );

  // Try to find main/article content
  const mainMatch = content.match(
    /<main[\s\S]*?>([\s\S]*?)<\/main>/i,
  );
  const articleMatch = content.match(
    /<article[\s\S]*?>([\s\S]*?)<\/article>/i,
  );

  if (mainMatch) {
    content = mainMatch[1];
  } else if (articleMatch) {
    content = articleMatch[1];
  } else {
    // Fall back to body
    const bodyMatch = content.match(
      /<body[\s\S]*?>([\s\S]*?)<\/body>/i,
    );
    if (bodyMatch) {
      content = bodyMatch[1];
    }
  }

  return content;
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Perplexica-LegalResearch/1.0 (Legal Research Assistant)',
        Accept:
          'text/html,application/xhtml+xml,application/pdf,*/*;q=0.8',
      },
      redirect: 'follow',
    });
    return response;
  } finally {
    clearTimeout(timeout);
  }
}

async function crawlHtmlPage(url: string): Promise<{
  page: CrawledPage;
  links: string[];
} | null> {
  try {
    const response = await fetchWithTimeout(url);

    if (!response.ok) {
      console.log(`[Legal Crawler] HTTP ${response.status} for ${url}`);
      return null;
    }

    const contentType = response.headers.get('content-type') || '';

    if (contentType.includes('application/pdf')) {
      return await crawlPdfFromResponse(url, response);
    }

    if (!contentType.includes('text/html')) {
      return null;
    }

    const html = await response.text();
    const title = extractTitle(html);
    const mainContent = extractMainContent(html);
    const markdown = turndown.turndown(mainContent);
    const links = extractLinks(html, url);

    return {
      page: {
        url,
        title,
        content: markdown,
        contentType: 'html',
        crawledAt: new Date().toISOString(),
        byteSize: new TextEncoder().encode(markdown).length,
      },
      links,
    };
  } catch (err) {
    console.error(`[Legal Crawler] Error crawling ${url}:`, err);
    return null;
  }
}

async function crawlPdfFromResponse(
  url: string,
  response: Response,
): Promise<{ page: CrawledPage; links: string[] } | null> {
  try {
    const contentLength = response.headers.get('content-length');
    if (contentLength && parseInt(contentLength) > PDF_MAX_SIZE_BYTES) {
      console.log(
        `[Legal Crawler] PDF too large (${contentLength} bytes): ${url}`,
      );
      return null;
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (buffer.length > PDF_MAX_SIZE_BYTES) {
      console.log(
        `[Legal Crawler] PDF too large (${buffer.length} bytes): ${url}`,
      );
      return null;
    }

    const parser = new PDFParse({
      data: buffer,
      CanvasFactory,
    });

    const pdfText = await parser.getText().then((res) => res.text);

    // Extract title from URL path or first line of text
    const urlPath = new URL(url).pathname;
    const fileName = urlPath.split('/').pop() || 'document';
    const title = fileName.replace(/\.pdf$/i, '').replace(/[-_]/g, ' ');

    return {
      page: {
        url,
        title,
        content: pdfText,
        contentType: 'pdf',
        crawledAt: new Date().toISOString(),
        byteSize: buffer.length,
      },
      links: [], // PDFs don't contain crawlable links
    };
  } catch (err) {
    console.error(`[Legal Crawler] Error parsing PDF ${url}:`, err);
    return null;
  }
}

async function crawlPdf(
  url: string,
): Promise<{ page: CrawledPage; links: string[] } | null> {
  try {
    const response = await fetchWithTimeout(url, 60000); // Longer timeout for PDFs

    if (!response.ok) {
      console.log(`[Legal Crawler] HTTP ${response.status} for PDF ${url}`);
      return null;
    }

    return await crawlPdfFromResponse(url, response);
  } catch (err) {
    console.error(`[Legal Crawler] Error fetching PDF ${url}:`, err);
    return null;
  }
}

export type CrawlEventCallback = (progress: CrawlProgress) => void;

export async function crawlSite(
  onProgress?: CrawlEventCallback,
): Promise<CrawledPage[]> {
  const visited = new Set<string>();
  const queue: string[] = [TARGET_ORIGIN + '/'];
  const pages: CrawledPage[] = [];
  const pdfUrls = new Set<string>();

  const progress: CrawlProgress = {
    status: 'crawling',
    pagesDiscovered: 1,
    pagesCrawled: 0,
    pdfsDiscovered: 0,
    pdfsCrawled: 0,
    chunksIndexed: 0,
    errors: [],
    startedAt: new Date().toISOString(),
    completedAt: null,
    currentUrl: null,
  };

  onProgress?.(progress);

  // Phase 1: Crawl HTML pages and discover PDFs
  while (queue.length > 0 && visited.size < MAX_PAGES) {
    const url = queue.shift()!;

    if (visited.has(url)) continue;
    visited.add(url);

    // Check if it's a PDF URL
    if (url.toLowerCase().endsWith('.pdf')) {
      pdfUrls.add(url);
      progress.pdfsDiscovered = pdfUrls.size;
      onProgress?.(progress);
      continue;
    }

    progress.currentUrl = url;
    onProgress?.(progress);

    const result = await crawlHtmlPage(url);

    if (result) {
      if (result.page.content.trim().length > 50) {
        pages.push(result.page);
      }

      // Add discovered links to queue
      for (const link of result.links) {
        if (!visited.has(link)) {
          if (link.toLowerCase().endsWith('.pdf')) {
            pdfUrls.add(link);
          } else {
            queue.push(link);
          }
        }
      }

      progress.pagesCrawled++;
      progress.pagesDiscovered = visited.size + queue.length;
      progress.pdfsDiscovered = pdfUrls.size;
      onProgress?.(progress);
    }

    // Rate limiting
    await new Promise((resolve) => setTimeout(resolve, CRAWL_DELAY_MS));
  }

  // Phase 2: Crawl all discovered PDFs
  console.log(
    `[Legal Crawler] Crawling ${pdfUrls.size} discovered PDFs...`,
  );

  for (const pdfUrl of pdfUrls) {
    progress.currentUrl = pdfUrl;
    onProgress?.(progress);

    const result = await crawlPdf(pdfUrl);

    if (result && result.page.content.trim().length > 50) {
      pages.push(result.page);
      progress.pdfsCrawled++;
    } else {
      progress.errors.push(`Failed to process PDF: ${pdfUrl}`);
    }

    onProgress?.(progress);

    // Rate limiting for PDFs
    await new Promise((resolve) => setTimeout(resolve, CRAWL_DELAY_MS));
  }

  progress.status = 'complete';
  progress.completedAt = new Date().toISOString();
  progress.currentUrl = null;
  onProgress?.(progress);

  console.log(
    `[Legal Crawler] Crawl complete: ${pages.length} pages (${progress.pagesCrawled} HTML, ${progress.pdfsCrawled} PDFs)`,
  );

  return pages;
}
