import { CrawledPage } from './types';
import { crawlSite } from './crawler';
import BaseEmbedding from '../models/base/embedding';
import { splitText } from '../utils/splitText';

const SAMPLE_CHARS = 400;

export type TestCrawlSample = {
  url: string;
  title: string;
  contentType: 'html' | 'pdf';
  textLength: number;
  sample: string;
};

export type TestCrawlReport = {
  verdict: 'ok' | 'partial' | 'failed';
  summary: string;
  checks: { name: string; passed: boolean; detail: string }[];
  htmlPages: TestCrawlSample[];
  pdfs: TestCrawlSample[];
  pdfsDiscovered: number;
  errors: string[];
  durationMs: number;
};

/**
 * Runs a tightly bounded crawl through the exact same code path as a full
 * crawl, plus an embedding round-trip, and reports what worked. Intended as a
 * pre-flight check before committing to a multi-hour indexing run: it answers
 * whether the site is reachable, whether HTML and PDF text extraction produce
 * usable content, whether links and PDFs are being discovered, and whether the
 * configured embedding model actually responds.
 */
export async function runTestCrawl(
  embeddingModel: BaseEmbedding<any> | null,
  options: { maxHtmlPages?: number; maxPdfs?: number } = {},
): Promise<TestCrawlReport> {
  const startedAt = Date.now();

  const maxHtmlPages = options.maxHtmlPages ?? 5;
  const maxPdfs = options.maxPdfs ?? 2;

  const htmlPages: TestCrawlSample[] = [];
  const pdfs: TestCrawlSample[] = [];
  const errors: string[] = [];
  let pdfsDiscovered = 0;

  const toSample = (page: CrawledPage): TestCrawlSample => ({
    url: page.url,
    title: page.title,
    contentType: page.contentType,
    textLength: page.content.length,
    sample: page.content.replace(/\s+/g, ' ').trim().slice(0, SAMPLE_CHARS),
  });

  try {
    await crawlSite(
      {
        onPage: async (page) => {
          (page.contentType === 'pdf' ? pdfs : htmlPages).push(toSample(page));
        },
        onProgress: (progress) => {
          pdfsDiscovered = Math.max(pdfsDiscovered, progress.pdfsDiscovered);
          if (progress.errors.length > errors.length) {
            errors.splice(0, errors.length, ...progress.errors.slice(0, 20));
          }
        },
      },
      { maxHtmlPages, maxPdfs, delayMs: 250 },
    );
  } catch (err) {
    errors.push(
      `Crawl aborted: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const checks: TestCrawlReport['checks'] = [];

  checks.push({
    name: 'Site reachable',
    passed: htmlPages.length > 0,
    detail:
      htmlPages.length > 0
        ? `Fetched ${htmlPages.length} page(s) successfully.`
        : 'No pages could be fetched. The site may be blocking automated access, or the server has no outbound network access.',
  });

  const htmlTextOk = htmlPages.some((p) => p.textLength > 200);
  checks.push({
    name: 'HTML text extraction',
    passed: htmlTextOk,
    detail: htmlTextOk
      ? `Longest page yielded ${Math.max(...htmlPages.map((p) => p.textLength))} characters of text.`
      : htmlPages.length === 0
        ? 'Skipped — no pages could be fetched.'
        : 'Pages were fetched but produced little or no text. The page markup may not match what the extractor expects.',
  });

  checks.push({
    name: 'PDF discovery',
    passed: pdfsDiscovered > 0,
    detail:
      pdfsDiscovered > 0
        ? `Found ${pdfsDiscovered} PDF link(s) from just ${htmlPages.length} page(s).`
        : 'No PDF links were found. Link discovery may be failing, or these pages genuinely link to none.',
  });

  const pdfTextOk = pdfs.some((p) => p.textLength > 200);
  checks.push({
    name: 'PDF text extraction',
    passed: pdfTextOk,
    detail: pdfTextOk
      ? `Extracted up to ${Math.max(...pdfs.map((p) => p.textLength))} characters from a sample PDF.`
      : pdfsDiscovered === 0
        ? 'Skipped — no PDFs were discovered to test.'
        : 'PDFs were found but no text could be extracted. They may be scanned images requiring OCR.',
  });

  if (embeddingModel) {
    const probeText =
      pdfs[0]?.sample || htmlPages[0]?.sample || 'Competition Appeal Tribunal';
    try {
      const chunks = splitText(probeText, 512, 128);
      const vectors = await embeddingModel.embedText(chunks.slice(0, 1));
      const dim = vectors[0]?.length ?? 0;

      checks.push({
        name: 'Embedding model',
        passed: dim > 0,
        detail:
          dim > 0
            ? `Embedding model responded with ${dim}-dimensional vectors.`
            : 'Embedding model returned an empty vector.',
      });
    } catch (err) {
      checks.push({
        name: 'Embedding model',
        passed: false,
        detail: `Embedding call failed: ${err instanceof Error ? err.message : String(err)}. Check the API key, quota, and provider settings before starting a full crawl.`,
      });
    }
  } else {
    checks.push({
      name: 'Embedding model',
      passed: false,
      detail:
        'No embedding model configured. Set one in Settings > Models before crawling.',
    });
  }

  const passedCount = checks.filter((c) => c.passed).length;
  const verdict: TestCrawlReport['verdict'] =
    passedCount === checks.length
      ? 'ok'
      : htmlPages.length === 0
        ? 'failed'
        : 'partial';

  const summary =
    verdict === 'ok'
      ? 'All checks passed. The full crawl should work.'
      : verdict === 'failed'
        ? 'Could not reach the site. A full crawl would produce nothing.'
        : `${passedCount} of ${checks.length} checks passed. Review the details before starting a full crawl.`;

  return {
    verdict,
    summary,
    checks,
    htmlPages,
    pdfs,
    pdfsDiscovered,
    errors: errors.slice(0, 20),
    durationMs: Date.now() - startedAt,
  };
}
