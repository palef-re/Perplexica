import path from 'path';
import fs from 'fs';
import { CrawledPage, CrawlProgress, IndexedChunk, LegalIndexData } from './types';
import { crawlSite } from './crawler';
import { splitText } from '../utils/splitText';
import BaseEmbedding from '../models/base/embedding';

const DATA_DIR = process.env.DATA_DIR || process.cwd();
const LEGAL_INDEX_DIR = path.join(DATA_DIR, 'data', 'legal');
const LEGAL_INDEX_PATH = path.join(LEGAL_INDEX_DIR, 'index.json');
const LEGAL_PROGRESS_PATH = path.join(LEGAL_INDEX_DIR, 'progress.json');

// Use larger chunks for legal documents to preserve context
const CHUNK_SIZE_HTML = 512;
const CHUNK_OVERLAP_HTML = 128;
const CHUNK_SIZE_PDF = 1024; // Larger for legal PDFs (judgments, transcripts)
const CHUNK_OVERLAP_PDF = 256;

// Embedding batch size to avoid overwhelming the API
const EMBEDDING_BATCH_SIZE = 32;

let currentProgress: CrawlProgress | null = null;

function ensureDirectoryExists() {
  if (!fs.existsSync(LEGAL_INDEX_DIR)) {
    fs.mkdirSync(LEGAL_INDEX_DIR, { recursive: true });
  }
}

function saveProgress(progress: CrawlProgress) {
  ensureDirectoryExists();
  currentProgress = progress;
  fs.writeFileSync(LEGAL_PROGRESS_PATH, JSON.stringify(progress, null, 2));
}

export function getProgress(): CrawlProgress | null {
  if (currentProgress) return currentProgress;

  try {
    if (fs.existsSync(LEGAL_PROGRESS_PATH)) {
      return JSON.parse(fs.readFileSync(LEGAL_PROGRESS_PATH, 'utf-8'));
    }
  } catch {
    // ignore
  }

  return null;
}

export function getIndexInfo(): {
  exists: boolean;
  pageCount: number;
  chunkCount: number;
  lastCrawledAt: string | null;
  targetSite: string;
} {
  try {
    if (fs.existsSync(LEGAL_INDEX_PATH)) {
      const data: LegalIndexData = JSON.parse(
        fs.readFileSync(LEGAL_INDEX_PATH, 'utf-8'),
      );
      return {
        exists: true,
        pageCount: data.pages.length,
        chunkCount: data.chunks.length,
        lastCrawledAt: data.lastCrawledAt,
        targetSite: data.targetSite,
      };
    }
  } catch {
    // ignore
  }

  return {
    exists: false,
    pageCount: 0,
    chunkCount: 0,
    lastCrawledAt: null,
    targetSite: 'https://www.catribunal.org.uk',
  };
}

function chunkPage(page: CrawledPage): { content: string; chunkIndex: number }[] {
  const isPdf = page.contentType === 'pdf';
  const chunkSize = isPdf ? CHUNK_SIZE_PDF : CHUNK_SIZE_HTML;
  const overlap = isPdf ? CHUNK_OVERLAP_PDF : CHUNK_OVERLAP_HTML;

  const textChunks = splitText(page.content, chunkSize, overlap);

  return textChunks.map((content, i) => ({
    content,
    chunkIndex: i,
  }));
}

async function embedChunksInBatches(
  chunks: string[],
  embeddingModel: BaseEmbedding<any>,
): Promise<number[][]> {
  const allEmbeddings: number[][] = [];

  for (let i = 0; i < chunks.length; i += EMBEDDING_BATCH_SIZE) {
    const batch = chunks.slice(i, i + EMBEDDING_BATCH_SIZE);
    const batchEmbeddings = await embeddingModel.embedText(batch);
    allEmbeddings.push(...batchEmbeddings);
  }

  return allEmbeddings;
}

export async function buildIndex(
  embeddingModel: BaseEmbedding<any>,
): Promise<LegalIndexData> {
  ensureDirectoryExists();

  const progress: CrawlProgress = {
    status: 'crawling',
    pagesDiscovered: 0,
    pagesCrawled: 0,
    pdfsDiscovered: 0,
    pdfsCrawled: 0,
    chunksIndexed: 0,
    errors: [],
    startedAt: new Date().toISOString(),
    completedAt: null,
    currentUrl: null,
  };

  saveProgress(progress);

  // Phase 1: Crawl the site
  const crawledPages = await crawlSite((crawlProgress) => {
    Object.assign(progress, crawlProgress);
    saveProgress(progress);
  });

  // Phase 2: Index all crawled pages
  progress.status = 'indexing';
  progress.currentUrl = null;
  saveProgress(progress);

  const indexData: LegalIndexData = {
    version: 1,
    targetSite: 'https://www.catribunal.org.uk',
    lastCrawledAt: new Date().toISOString(),
    pages: [],
    chunks: [],
  };

  for (const page of crawledPages) {
    progress.currentUrl = page.url;
    saveProgress(progress);

    const pageChunks = chunkPage(page);

    if (pageChunks.length === 0) continue;

    // Generate embeddings for all chunks of this page
    const chunkTexts = pageChunks.map((c) => c.content);

    try {
      const embeddings = await embedChunksInBatches(chunkTexts, embeddingModel);

      const indexedChunks: IndexedChunk[] = pageChunks.map((chunk, i) => ({
        content: chunk.content,
        embedding: embeddings[i],
        metadata: {
          url: page.url,
          title: page.title,
          contentType: page.contentType,
          chunkIndex: chunk.chunkIndex,
          totalChunks: pageChunks.length,
        },
      }));

      indexData.chunks.push(...indexedChunks);
      indexData.pages.push({
        url: page.url,
        title: page.title,
        contentType: page.contentType,
        chunkCount: pageChunks.length,
      });

      progress.chunksIndexed = indexData.chunks.length;
      saveProgress(progress);
    } catch (err) {
      console.error(
        `[Legal Indexer] Error embedding chunks for ${page.url}:`,
        err,
      );
      progress.errors.push(`Embedding failed for: ${page.url}`);
      saveProgress(progress);
    }
  }

  // Save the completed index
  fs.writeFileSync(LEGAL_INDEX_PATH, JSON.stringify(indexData));

  progress.status = 'complete';
  progress.completedAt = new Date().toISOString();
  progress.currentUrl = null;
  saveProgress(progress);

  console.log(
    `[Legal Indexer] Index built: ${indexData.pages.length} pages, ${indexData.chunks.length} chunks`,
  );

  return indexData;
}

export function loadIndex(): LegalIndexData | null {
  try {
    if (fs.existsSync(LEGAL_INDEX_PATH)) {
      return JSON.parse(fs.readFileSync(LEGAL_INDEX_PATH, 'utf-8'));
    }
  } catch (err) {
    console.error('[Legal Indexer] Error loading index:', err);
  }

  return null;
}

export function isIndexing(): boolean {
  const progress = getProgress();
  return (
    progress !== null &&
    (progress.status === 'crawling' || progress.status === 'indexing')
  );
}
