export type CrawlStatus = 'idle' | 'crawling' | 'complete' | 'error';

export type CrawledPage = {
  url: string;
  title: string;
  content: string;
  contentType: 'html' | 'pdf';
  crawledAt: string;
  byteSize: number;
};

export type ChunkMetadata = {
  url: string;
  title: string;
  contentType: 'html' | 'pdf';
  chunkIndex: number;
  totalChunks: number;
};

export type ChunkRecord = {
  content: string;
  metadata: ChunkMetadata;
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
  updatedAt: string | null;
  currentUrl: string | null;
  statusMessage?: string;
};

export type IndexedPage = {
  url: string;
  title: string;
  contentType: 'html' | 'pdf';
  chunkCount: number;
};

export type LegalIndexMeta = {
  version: number;
  targetSite: string;
  lastCrawledAt: string;
  embeddingDim: number;
  embeddingModelKey: string;
  chunkCount: number;
  pages: IndexedPage[];
};
