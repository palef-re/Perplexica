export type CrawlStatus = 'idle' | 'crawling' | 'indexing' | 'complete' | 'error';

export type CrawledPage = {
  url: string;
  title: string;
  content: string;
  contentType: 'html' | 'pdf';
  crawledAt: string;
  byteSize: number;
};

export type IndexedChunk = {
  content: string;
  embedding: number[];
  metadata: {
    url: string;
    title: string;
    contentType: 'html' | 'pdf';
    chunkIndex: number;
    totalChunks: number;
  };
};

export type CrawlProgress = {
  status: CrawlStatus;
  pagesDiscovered: number;
  pagesCrawled: number;
  pdfsDiscovered: number;
  pdfsCrawled: number;
  chunksIndexed: number;
  errors: string[];
  startedAt: string | null;
  completedAt: string | null;
  currentUrl: string | null;
};

export type LegalIndexData = {
  version: number;
  targetSite: string;
  lastCrawledAt: string;
  pages: {
    url: string;
    title: string;
    contentType: 'html' | 'pdf';
    chunkCount: number;
  }[];
  chunks: IndexedChunk[];
};
