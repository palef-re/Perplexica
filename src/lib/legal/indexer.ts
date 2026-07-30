import path from 'path';
import fs from 'fs';
import {
  ChunkRecord,
  CrawledPage,
  CrawlProgress,
  LegalIndexMeta,
} from './types';
import { crawlSite } from './crawler';
import { splitText } from '../utils/splitText';
import BaseEmbedding from '../models/base/embedding';

const DATA_DIR = process.env.DATA_DIR || process.cwd();
const LEGAL_DIR = path.join(DATA_DIR, 'data', 'legal');
const INDEX_DIR = path.join(LEGAL_DIR, 'index');
const BUILD_DIR = path.join(LEGAL_DIR, 'index-build');
const PROGRESS_PATH = path.join(LEGAL_DIR, 'progress.json');

const META_FILE = 'meta.json';
const CHUNKS_FILE = 'chunks.jsonl';
const EMBEDDINGS_FILE = 'embeddings.bin';

// Larger chunks for legal PDFs (judgments, transcripts) to preserve context
const CHUNK_SIZE_HTML = 512;
const CHUNK_OVERLAP_HTML = 128;
const CHUNK_SIZE_PDF = 1024;
const CHUNK_OVERLAP_PDF = 256;

const EMBEDDING_BATCH_SIZE = 32;

// The build lock lives on `global` so it survives Next.js dev-mode bundle
// duplication (same pattern as SessionManager). A lock in progress.json alone
// would go stale if the server died mid-crawl and block rebuilds forever.
const g = global as any;

const isBuildActive = (): boolean => g._legalIndexBuildActive === true;
const setBuildActive = (active: boolean) => {
  g._legalIndexBuildActive = active;
};

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function saveProgress(progress: CrawlProgress) {
  ensureDir(LEGAL_DIR);
  fs.writeFileSync(PROGRESS_PATH, JSON.stringify(progress, null, 2));
}

export function getProgress(): CrawlProgress | null {
  try {
    if (!fs.existsSync(PROGRESS_PATH)) return null;

    const progress: CrawlProgress = JSON.parse(
      fs.readFileSync(PROGRESS_PATH, 'utf-8'),
    );

    // Progress file says a crawl is running but no build is active in this
    // process: the server restarted mid-crawl. Surface that instead of
    // reporting a phantom in-progress crawl (which would also block rebuilds).
    if (progress.status === 'crawling' && !isBuildActive()) {
      progress.status = 'error';
      progress.statusMessage =
        'The crawl was interrupted (server restarted). Start a new crawl to rebuild the index.';
      saveProgress(progress);
    }

    return progress;
  } catch {
    return null;
  }
}

export function isIndexing(): boolean {
  return isBuildActive();
}

/**
 * Atomically checks the build lock and launches the build in the background.
 * Returns false if a build is already running. The check and buildIndex's own
 * synchronous lock acquisition run in one event-loop tick, so two concurrent
 * callers cannot both observe "not active" and both report success.
 */
export function startBuildInBackground(
  embeddingModel: BaseEmbedding<any>,
  embeddingModelKey: string,
): boolean {
  if (isBuildActive()) return false;

  buildIndex(embeddingModel, embeddingModelKey).catch((err) => {
    console.error('[Legal Indexer] Background build failed:', err);
  });

  return true;
}

export function getIndexDir(): string {
  return INDEX_DIR;
}

export function loadIndexMeta(): LegalIndexMeta | null {
  try {
    const metaPath = path.join(INDEX_DIR, META_FILE);
    if (!fs.existsSync(metaPath)) return null;
    return JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
  } catch (err) {
    console.error('[Legal Indexer] Error loading index meta:', err);
    return null;
  }
}

export function getIndexInfo(): {
  exists: boolean;
  pageCount: number;
  chunkCount: number;
  lastCrawledAt: string | null;
  embeddingModelKey: string | null;
  targetSite: string;
} {
  const meta = loadIndexMeta();

  if (!meta) {
    return {
      exists: false,
      pageCount: 0,
      chunkCount: 0,
      lastCrawledAt: null,
      embeddingModelKey: null,
      targetSite: 'https://www.catribunal.org.uk',
    };
  }

  return {
    exists: true,
    pageCount: meta.pages.length,
    chunkCount: meta.chunkCount,
    lastCrawledAt: meta.lastCrawledAt,
    embeddingModelKey: meta.embeddingModelKey,
    targetSite: meta.targetSite,
  };
}

function chunkPage(page: CrawledPage): string[] {
  const isPdf = page.contentType === 'pdf';
  return splitText(
    page.content,
    isPdf ? CHUNK_SIZE_PDF : CHUNK_SIZE_HTML,
    isPdf ? CHUNK_OVERLAP_PDF : CHUNK_OVERLAP_HTML,
  );
}

async function embedInBatches(
  texts: string[],
  embeddingModel: BaseEmbedding<any>,
): Promise<number[][]> {
  const all: number[][] = [];

  for (let i = 0; i < texts.length; i += EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBEDDING_BATCH_SIZE);
    const embeddings = await embeddingModel.embedText(batch);
    all.push(...embeddings);
  }

  return all;
}

/**
 * Crawls the target site and builds the index incrementally: each page is
 * chunked, embedded, and appended to the on-disk build (chunks as JSONL,
 * embeddings as contiguous float32) as soon as it is crawled, so memory stays
 * bounded and a crash preserves completed work in the build directory. On
 * success the build atomically replaces the live index, which remains
 * searchable throughout.
 */
export async function buildIndex(
  embeddingModel: BaseEmbedding<any>,
  embeddingModelKey: string = 'unknown',
): Promise<LegalIndexMeta> {
  if (isBuildActive()) {
    throw new Error('A crawl is already in progress');
  }

  setBuildActive(true);

  try {
    ensureDir(LEGAL_DIR);
    fs.rmSync(BUILD_DIR, { recursive: true, force: true });
    ensureDir(BUILD_DIR);

    const chunksPath = path.join(BUILD_DIR, CHUNKS_FILE);
    const embeddingsPath = path.join(BUILD_DIR, EMBEDDINGS_FILE);
    const metaPath = path.join(BUILD_DIR, META_FILE);

    const meta: LegalIndexMeta = {
      version: 2,
      targetSite: 'https://www.catribunal.org.uk',
      lastCrawledAt: new Date().toISOString(),
      embeddingDim: 0,
      embeddingModelKey,
      chunkCount: 0,
      pages: [],
    };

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
      updatedAt: new Date().toISOString(),
      currentUrl: null,
    };

    saveProgress(progress);

    // A run of consecutive embedding failures means the provider is down or
    // the key/quota is dead. Abort instead of burning hours crawling with no
    // indexing — and, critically, instead of promoting a partial index over a
    // previously good one at the end.
    const MAX_CONSECUTIVE_EMBED_FAILURES = 20;
    let consecutiveEmbedFailures = 0;
    let pagesSinceMetaWrite = 0;

    const indexPage = async (page: CrawledPage) => {
      const chunkTexts = chunkPage(page);
      if (chunkTexts.length === 0) return;

      let embeddings: number[][];
      try {
        embeddings = await embedInBatches(chunkTexts, embeddingModel);
        consecutiveEmbedFailures = 0;
      } catch (err) {
        console.error(`[Legal Indexer] Embedding failed for ${page.url}:`, err);
        consecutiveEmbedFailures++;

        if (consecutiveEmbedFailures >= MAX_CONSECUTIVE_EMBED_FAILURES) {
          throw new Error(
            `Embedding failed for ${MAX_CONSECUTIVE_EMBED_FAILURES} pages in a row (last: ${page.url}) — check the embedding provider, API key, and quota. The previous index (if any) has been kept.`,
          );
        }

        if (progress.errors.length < 500) {
          progress.errors.push(`Embedding failed for: ${page.url}`);
        }
        saveProgress(progress);
        return;
      }

      if (embeddings.length !== chunkTexts.length) {
        if (progress.errors.length < 500) {
          progress.errors.push(`Embedding count mismatch for: ${page.url}`);
        }
        saveProgress(progress);
        return;
      }

      if (meta.embeddingDim === 0 && embeddings.length > 0) {
        meta.embeddingDim = embeddings[0].length;
      }

      const validPairs = chunkTexts
        .map((content, i) => ({ content, embedding: embeddings[i] }))
        .filter((p) => p.embedding.length === meta.embeddingDim);

      if (validPairs.length === 0) return;

      const lines =
        validPairs
          .map((p, i) =>
            JSON.stringify({
              content: p.content,
              metadata: {
                url: page.url,
                title: page.title,
                contentType: page.contentType,
                chunkIndex: i,
                totalChunks: validPairs.length,
              },
            } satisfies ChunkRecord),
          )
          .join('\n') + '\n';

      const floats = new Float32Array(meta.embeddingDim * validPairs.length);
      validPairs.forEach((p, i) =>
        floats.set(p.embedding, i * meta.embeddingDim),
      );

      // Append chunk lines and embedding bytes; row i of the .bin file always
      // corresponds to line i of the .jsonl file.
      fs.appendFileSync(chunksPath, lines);
      fs.appendFileSync(embeddingsPath, Buffer.from(floats.buffer));

      meta.chunkCount += validPairs.length;
      meta.pages.push({
        url: page.url,
        title: page.title,
        contentType: page.contentType,
        chunkCount: validPairs.length,
      });

      // Keep the build's meta reasonably current (throttled — the pages array
      // grows large and rewriting it on every page adds up over thousands)
      pagesSinceMetaWrite++;
      if (pagesSinceMetaWrite >= 20) {
        fs.writeFileSync(metaPath, JSON.stringify(meta));
        pagesSinceMetaWrite = 0;
      }

      progress.chunksIndexed = meta.chunkCount;
    };

    await crawlSite({
      onPage: indexPage,
      onProgress: (crawlProgress) => {
        Object.assign(progress, crawlProgress, {
          chunksIndexed: meta.chunkCount,
          startedAt: progress.startedAt,
        });
        saveProgress(progress);
      },
    });

    meta.lastCrawledAt = new Date().toISOString();
    fs.writeFileSync(metaPath, JSON.stringify(meta));

    if (meta.chunkCount === 0) {
      progress.status = 'error';
      progress.statusMessage =
        'Crawl finished but no content could be indexed. The site may be blocking automated access.';
      progress.completedAt = new Date().toISOString();
      saveProgress(progress);
      throw new Error('Crawl produced no indexable content');
    }

    // Atomically promote the build to the live index
    fs.rmSync(INDEX_DIR, { recursive: true, force: true });
    fs.renameSync(BUILD_DIR, INDEX_DIR);

    progress.status = 'complete';
    progress.completedAt = new Date().toISOString();
    progress.currentUrl = null;
    saveProgress(progress);

    console.log(
      `[Legal Indexer] Index built: ${meta.pages.length} pages, ${meta.chunkCount} chunks`,
    );

    return meta;
  } catch (err) {
    const progress = getProgress();
    if (progress && progress.status !== 'error') {
      progress.status = 'error';
      progress.statusMessage =
        err instanceof Error ? err.message : 'Crawl failed';
      progress.completedAt = new Date().toISOString();
      saveProgress(progress);
    }
    throw err;
  } finally {
    setBuildActive(false);
  }
}
