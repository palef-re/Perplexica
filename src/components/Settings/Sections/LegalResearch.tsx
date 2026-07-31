'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

type IndexInfo = {
  exists: boolean;
  pageCount: number;
  chunkCount: number;
  lastCrawledAt: string | null;
  embeddingModelKey: string | null;
  targetSite: string;
};

type CrawlProgress = {
  status: string;
  pagesDiscovered: number;
  pagesCrawled: number;
  pdfsDiscovered: number;
  pdfsCrawled: number;
  chunksIndexed: number;
  errors: string[];
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string | null;
  currentUrl: string | null;
  statusMessage?: string;
};

type StatusResponse = {
  index: IndexInfo;
  progress: CrawlProgress | null;
  isIndexing: boolean;
};

type TestCrawlSample = {
  url: string;
  title: string;
  contentType: 'html' | 'pdf';
  textLength: number;
  sample: string;
};

type TestCrawlReport = {
  verdict: 'ok' | 'partial' | 'failed';
  summary: string;
  checks: { name: string; passed: boolean; detail: string }[];
  htmlPages: TestCrawlSample[];
  pdfs: TestCrawlSample[];
  pdfsDiscovered: number;
  errors: string[];
  durationMs: number;
};

const LegalResearch = (_props: { fields?: any; values?: any }) => {
  const [indexInfo, setIndexInfo] = useState<IndexInfo | null>(null);
  const [progress, setProgress] = useState<CrawlProgress | null>(null);
  const [isCrawling, setIsCrawling] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isTesting, setIsTesting] = useState(false);
  const [testReport, setTestReport] = useState<TestCrawlReport | null>(null);
  const wasCrawlingRef = useRef(false);

  const fetchStatus = useCallback(async (): Promise<StatusResponse | null> => {
    try {
      const res = await fetch('/api/legal/status');

      // A transient 5xx (proxy hiccup, server briefly busy) must not be
      // mistaken for "crawl stopped" — callers treat null as "no information"
      if (!res.ok) return null;

      const data: StatusResponse = await res.json();

      setIndexInfo(data.index);
      setProgress(data.progress);
      setIsCrawling(data.isIndexing);

      return data;
    } catch (err) {
      console.error('Error fetching legal status:', err);
      return null;
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  // Poll while a crawl is running; announce the outcome when it stops
  useEffect(() => {
    if (!isCrawling) return;

    wasCrawlingRef.current = true;

    const interval = setInterval(async () => {
      const data = await fetchStatus();
      if (!data) return;

      if (!data.isIndexing && wasCrawlingRef.current) {
        wasCrawlingRef.current = false;
        clearInterval(interval);

        if (data.progress?.status === 'complete') {
          toast.success('Legal research index has been built.');
        } else {
          toast.error(
            data.progress?.statusMessage ||
              'The crawl stopped before completing. Check the status panel for details.',
          );
        }
      }
    }, 3000);

    return () => clearInterval(interval);
  }, [isCrawling, fetchStatus]);

  const runTestCrawl = async () => {
    setIsTesting(true);
    setTestReport(null);

    try {
      const res = await fetch('/api/legal/test-crawl', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          embeddingModelKey: localStorage.getItem('embeddingModelKey'),
          embeddingModelProviderId: localStorage.getItem(
            'embeddingModelProviderId',
          ),
        }),
      });

      if (!res.ok) {
        toast.error(
          res.status === 409
            ? 'A full crawl is already in progress.'
            : 'Test crawl failed to run.',
        );
        return;
      }

      const report: TestCrawlReport = await res.json();
      setTestReport(report);

      if (report.verdict === 'ok') toast.success(report.summary);
      else if (report.verdict === 'partial') toast.warning(report.summary);
      else toast.error(report.summary);
    } catch (err) {
      console.error('Error running test crawl:', err);
      toast.error('Test crawl failed to run.');
    } finally {
      setIsTesting(false);
    }
  };

  const startCrawl = async () => {
    const embeddingModelKey = localStorage.getItem('embeddingModelKey');
    const embeddingModelProviderId = localStorage.getItem(
      'embeddingModelProviderId',
    );

    if (!embeddingModelKey || !embeddingModelProviderId) {
      toast.error(
        'Please configure an embedding model in Models settings first.',
      );
      return;
    }

    try {
      const res = await fetch('/api/legal/crawl', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          embeddingModelKey,
          embeddingModelProviderId,
        }),
      });

      if (res.status === 409) {
        toast.error('A crawl is already in progress.');
        setIsCrawling(true);
        return;
      }

      if (!res.ok) {
        toast.error('Failed to start crawl.');
        return;
      }

      // Clear the previous crawl's data so the panel doesn't show a stale
      // error/complete status until the first poll comes back
      setProgress(null);
      setIsCrawling(true);
      toast.success('Crawl started. This may take a while for large sites.');
    } catch (err) {
      console.error('Error starting crawl:', err);
      toast.error('Failed to start crawl.');
    }
  };

  if (isLoading) {
    return (
      <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
        <p className="text-sm text-black/50 dark:text-white/50">Loading...</p>
      </div>
    );
  }

  const crawlFailed = !isCrawling && progress?.status === 'error';

  return (
    <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
      {/* Target site info */}
      <div className="space-y-2">
        <h5 className="text-sm font-medium text-black dark:text-white">
          Target Website
        </h5>
        <p className="text-xs text-black/70 dark:text-white/70">
          <a
            href="https://www.catribunal.org.uk"
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-500 hover:underline"
          >
            www.catribunal.org.uk
          </a>{' '}
          — UK Competition Appeal Tribunal
        </p>
        <p className="text-xs text-black/50 dark:text-white/50">
          The crawler will index all HTML pages and PDF documents (judgments,
          decisions, orders, transcripts, rules, and practice directions) across
          the entire site.
        </p>
      </div>

      {/* Index status */}
      <div className="space-y-2">
        <h5 className="text-sm font-medium text-black dark:text-white">
          Index Status
        </h5>
        {indexInfo?.exists ? (
          <div className="bg-light-100 dark:bg-dark-100 rounded-lg p-3 space-y-1">
            <div className="flex justify-between">
              <span className="text-xs text-black/70 dark:text-white/70">
                Pages indexed
              </span>
              <span className="text-xs font-medium text-black dark:text-white">
                {indexInfo.pageCount}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-xs text-black/70 dark:text-white/70">
                Chunks indexed
              </span>
              <span className="text-xs font-medium text-black dark:text-white">
                {indexInfo.chunkCount}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-xs text-black/70 dark:text-white/70">
                Last crawled
              </span>
              <span className="text-xs font-medium text-black dark:text-white">
                {indexInfo.lastCrawledAt
                  ? new Date(indexInfo.lastCrawledAt).toLocaleDateString()
                  : 'Never'}
              </span>
            </div>
            {indexInfo.embeddingModelKey && (
              <div className="flex justify-between">
                <span className="text-xs text-black/70 dark:text-white/70">
                  Embedding model
                </span>
                <span className="text-xs font-medium text-black dark:text-white">
                  {indexInfo.embeddingModelKey}
                </span>
              </div>
            )}
          </div>
        ) : (
          <p className="text-xs text-amber-500">
            No index built yet. Click the button below to start crawling.
          </p>
        )}
        {crawlFailed && (
          <p className="text-xs text-red-400">
            {progress?.statusMessage ||
              'The last crawl did not complete. You can start a new one.'}
          </p>
        )}
      </div>

      {/* Crawl progress */}
      {isCrawling && (
        <div className="space-y-2">
          <h5 className="text-sm font-medium text-black dark:text-white">
            Crawl Progress
          </h5>
          <div className="bg-light-100 dark:bg-dark-100 rounded-lg p-3 space-y-1">
            <div className="flex justify-between">
              <span className="text-xs text-black/70 dark:text-white/70">
                Status
              </span>
              <span className="text-xs font-medium text-sky-500 capitalize">
                {progress?.status ?? 'starting'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-xs text-black/70 dark:text-white/70">
                HTML pages crawled
              </span>
              <span className="text-xs font-medium text-black dark:text-white">
                {progress?.pagesCrawled ?? 0}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-xs text-black/70 dark:text-white/70">
                PDFs discovered / crawled
              </span>
              <span className="text-xs font-medium text-black dark:text-white">
                {progress?.pdfsDiscovered ?? 0} / {progress?.pdfsCrawled ?? 0}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-xs text-black/70 dark:text-white/70">
                Chunks indexed
              </span>
              <span className="text-xs font-medium text-black dark:text-white">
                {progress?.chunksIndexed ?? 0}
              </span>
            </div>
            {progress?.currentUrl && (
              <div className="mt-2">
                <span className="text-[10px] text-black/40 dark:text-white/40 break-all">
                  {progress.currentUrl}
                </span>
              </div>
            )}
            {progress && progress.errors.length > 0 && (
              <div className="mt-2">
                <span className="text-[10px] text-red-400">
                  {progress.errors.length} error(s)
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Test crawl report */}
      {testReport && (
        <div className="space-y-2">
          <h5 className="text-sm font-medium text-black dark:text-white">
            Test Crawl Results
          </h5>
          <div className="bg-light-100 dark:bg-dark-100 rounded-lg p-3 space-y-2">
            <p
              className={
                testReport.verdict === 'ok'
                  ? 'text-xs text-green-500'
                  : testReport.verdict === 'partial'
                    ? 'text-xs text-amber-500'
                    : 'text-xs text-red-400'
              }
            >
              {testReport.summary}
            </p>

            <div className="space-y-1">
              {testReport.checks.map((check) => (
                <div key={check.name} className="flex flex-row space-x-2">
                  <span
                    className={
                      check.passed
                        ? 'text-xs text-green-500'
                        : 'text-xs text-red-400'
                    }
                  >
                    {check.passed ? '✓' : '✗'}
                  </span>
                  <div className="flex flex-col">
                    <span className="text-xs text-black/80 dark:text-white/80">
                      {check.name}
                    </span>
                    <span className="text-[10px] text-black/50 dark:text-white/50">
                      {check.detail}
                    </span>
                  </div>
                </div>
              ))}
            </div>

            {(testReport.htmlPages.length > 0 ||
              testReport.pdfs.length > 0) && (
              <details className="pt-1">
                <summary className="text-[10px] text-black/50 dark:text-white/50 cursor-pointer">
                  Show extracted text samples
                </summary>
                <div className="mt-2 space-y-2">
                  {[...testReport.htmlPages, ...testReport.pdfs].map(
                    (sample) => (
                      <div key={sample.url} className="space-y-0.5">
                        <p className="text-[10px] font-medium text-black/70 dark:text-white/70">
                          [{sample.contentType.toUpperCase()}] {sample.title} (
                          {sample.textLength.toLocaleString()} chars)
                        </p>
                        <p className="text-[10px] text-black/40 dark:text-white/40 break-all">
                          {sample.url}
                        </p>
                        <p className="text-[10px] text-black/60 dark:text-white/60 italic">
                          {sample.sample}…
                        </p>
                      </div>
                    ),
                  )}
                </div>
              </details>
            )}

            {testReport.errors.length > 0 && (
              <details>
                <summary className="text-[10px] text-red-400 cursor-pointer">
                  {testReport.errors.length} error(s) during test
                </summary>
                <ul className="mt-1 space-y-0.5">
                  {testReport.errors.map((error, i) => (
                    <li
                      key={i}
                      className="text-[10px] text-black/50 dark:text-white/50 break-all"
                    >
                      {error}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        </div>
      )}

      {/* Actions */}
      <div className="space-y-2">
        <h5 className="text-sm font-medium text-black dark:text-white">
          Actions
        </h5>
        <div className="flex flex-row space-x-2">
          <button
            onClick={runTestCrawl}
            disabled={isCrawling || isTesting}
            className="px-4 py-2 text-xs font-medium rounded-lg border border-light-200 dark:border-dark-200 text-black/80 dark:text-white/80 hover:bg-light-200 hover:dark:bg-dark-200 disabled:opacity-50 disabled:cursor-not-allowed transition duration-200 active:scale-95"
          >
            {isTesting ? 'Testing...' : 'Run Test Crawl'}
          </button>
          <button
            onClick={startCrawl}
            disabled={isCrawling || isTesting}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-sky-500 text-white hover:bg-sky-600 disabled:opacity-50 disabled:cursor-not-allowed transition duration-200 active:scale-95"
          >
            {isCrawling
              ? 'Crawl in progress...'
              : crawlFailed
                ? 'Retry Crawl'
                : indexInfo?.exists
                  ? 'Rebuild Index'
                  : 'Start Crawl & Build Index'}
          </button>
        </div>
        <p className="text-[10px] text-black/40 dark:text-white/40">
          Run a test crawl first — it fetches a handful of pages and PDFs in
          under a minute and reports whether the site is reachable, text
          extraction works, and your embedding model responds. The full crawl
          fetches every page and PDF, which can take hours. The existing index
          (if any) stays searchable until a rebuild completes.
        </p>
      </div>
    </div>
  );
};

export default LegalResearch;
