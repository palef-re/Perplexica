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

const LegalResearch = (_props: { fields?: any; values?: any }) => {
  const [indexInfo, setIndexInfo] = useState<IndexInfo | null>(null);
  const [progress, setProgress] = useState<CrawlProgress | null>(null);
  const [isCrawling, setIsCrawling] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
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

      {/* Actions */}
      <div className="space-y-2">
        <h5 className="text-sm font-medium text-black dark:text-white">
          Actions
        </h5>
        <button
          onClick={startCrawl}
          disabled={isCrawling}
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
        <p className="text-[10px] text-black/40 dark:text-white/40">
          The crawl fetches all pages and PDFs from catribunal.org.uk, extracts
          text, and builds a searchable embedding index incrementally. The
          existing index (if any) stays searchable until the rebuild completes.
        </p>
      </div>
    </div>
  );
};

export default LegalResearch;
