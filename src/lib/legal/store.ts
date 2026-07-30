import fs from 'fs';
import path from 'path';
import readline from 'readline';
import BaseEmbedding from '../models/base/embedding';
import { Chunk } from '../types';
import { ChunkRecord, LegalIndexMeta } from './types';
import { getIndexDir, loadIndexMeta } from './indexer';

// Max chunks merged into a single result for one source URL, so one long
// judgment can't swallow the writer's whole context budget.
const MAX_CHUNKS_PER_URL = 4;

type LoadedIndex = {
  meta: LegalIndexMeta;
  records: ChunkRecord[];
  /** All embeddings, contiguous; record i occupies [i*dim, (i+1)*dim). */
  embeddings: Float32Array;
  /** meta.json mtime at load time, for cache invalidation. */
  loadedMtimeMs: number;
};

export type LegalQueryResult = {
  results: Chunk[];
  /** True when the current embedding model's dimension doesn't match the
   * model the index was built with — results will be empty. */
  dimMismatch: boolean;
};

// Cache on `global` so Next.js dev-mode bundle duplication shares one copy
const g = global as any;

const cosineFromFlat = (
  query: number[],
  embeddings: Float32Array,
  offset: number,
  dim: number,
): number => {
  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < dim; i++) {
    const a = query[i];
    const b = embeddings[offset + i];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }

  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
};

async function loadIndexFromDisk(): Promise<LoadedIndex | null> {
  const indexDir = getIndexDir();
  const metaPath = path.join(indexDir, 'meta.json');
  const chunksPath = path.join(indexDir, 'chunks.jsonl');
  const embeddingsPath = path.join(indexDir, 'embeddings.bin');

  const meta = loadIndexMeta();

  if (
    !meta ||
    !fs.existsSync(chunksPath) ||
    !fs.existsSync(embeddingsPath) ||
    meta.embeddingDim === 0
  ) {
    return null;
  }

  const loadedMtimeMs = fs.statSync(metaPath).mtimeMs;

  // Stream the JSONL line by line: the file can exceed V8's max string
  // length, so it must never be read as a single string.
  const records: ChunkRecord[] = [];
  const rl = readline.createInterface({
    input: fs.createReadStream(chunksPath, { encoding: 'utf-8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // Skip a torn/corrupt line rather than failing the whole load
    }
  }

  const buf = fs.readFileSync(embeddingsPath);
  const expectedBytes = records.length * meta.embeddingDim * 4;

  if (buf.length < expectedBytes) {
    console.error(
      `[LegalStore] embeddings.bin is smaller than expected (${buf.length} < ${expectedBytes}); index is corrupt`,
    );
    return null;
  }

  // Float32Array views require 4-byte alignment; copy if the buffer is offset
  let embeddings: Float32Array;
  if (buf.byteOffset % 4 === 0) {
    embeddings = new Float32Array(
      buf.buffer,
      buf.byteOffset,
      records.length * meta.embeddingDim,
    );
  } else {
    const copy = Buffer.alloc(expectedBytes);
    buf.copy(copy, 0, 0, expectedBytes);
    embeddings = new Float32Array(
      copy.buffer,
      0,
      records.length * meta.embeddingDim,
    );
  }

  console.log(
    `[LegalStore] Loaded ${records.length} chunks (${meta.embeddingDim}-dim embeddings) from legal index`,
  );

  return { meta, records, embeddings, loadedMtimeMs };
}

class LegalStore {
  private constructor(
    private index: LoadedIndex,
    private embeddingModel: BaseEmbedding<any>,
  ) {}

  /**
   * Returns a store backed by the cached in-memory index, reloading from disk
   * only when the index has been rebuilt (meta.json mtime changed). Returns
   * null when no index has been built yet.
   */
  static async getInstance(
    embeddingModel: BaseEmbedding<any>,
  ): Promise<LegalStore | null> {
    const cached: LoadedIndex | undefined = g._legalIndexCache;

    if (cached) {
      try {
        const metaPath = path.join(getIndexDir(), 'meta.json');
        if (fs.statSync(metaPath).mtimeMs === cached.loadedMtimeMs) {
          return new LegalStore(cached, embeddingModel);
        }
      } catch {
        // meta.json gone — fall through to reload
      }
    }

    // Serialize concurrent loads so parallel searches don't each parse the index
    if (!g._legalIndexLoadPromise) {
      g._legalIndexLoadPromise = loadIndexFromDisk().finally(() => {
        g._legalIndexLoadPromise = null;
      });
    }

    const loaded = await g._legalIndexLoadPromise;

    if (!loaded) {
      // Serve the stale cache during the brief rebuild swap window rather
      // than reporting the index as missing.
      return cached ? new LegalStore(cached, embeddingModel) : null;
    }

    g._legalIndexCache = loaded;
    return new LegalStore(loaded, embeddingModel);
  }

  async query(queries: string[], topK: number = 15): Promise<LegalQueryResult> {
    const { meta, records, embeddings } = this.index;
    const dim = meta.embeddingDim;

    if (records.length === 0) {
      return { results: [], dimMismatch: false };
    }

    const queryEmbeddings = await this.embeddingModel.embedText(queries);

    if (queryEmbeddings.some((q) => q.length !== dim)) {
      return { results: [], dimMismatch: true };
    }

    // Reciprocal Rank Fusion across queries, keyed by record ordinal so the
    // same chunk found by multiple queries accumulates one fused score. Only
    // the top ranks per query contribute — beyond that, 1/(rank+k) terms are
    // noise, and fusing the full corpus would mean sorting 100k+ entries per
    // search for a topK of 15.
    const RRF_DEPTH = 500;
    const fusedScores = new Map<number, number>();
    const k = 60;

    for (const queryEmbedding of queryEmbeddings) {
      const scored: { idx: number; score: number }[] = new Array(
        records.length,
      );

      for (let i = 0; i < records.length; i++) {
        scored[i] = {
          idx: i,
          score: cosineFromFlat(queryEmbedding, embeddings, i * dim, dim),
        };
      }

      scored.sort((a, b) => b.score - a.score);

      const depth = Math.min(RRF_DEPTH, scored.length);
      for (let rank = 0; rank < depth; rank++) {
        const { idx, score } = scored[rank];
        fusedScores.set(
          idx,
          (fusedScores.get(idx) || 0) + score / (rank + 1 + k),
        );
      }
    }

    const rankedIndices = Array.from(fusedScores.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([idx]) => idx);

    // Group top-ranked chunks by URL: each result is one source document with
    // its best chunks in document order. Only genuinely top-ranked chunks may
    // join a document's merge — without this bound, any chunk sharing a URL
    // with a top result would be pulled in regardless of relevance.
    const GROUPING_DEPTH = Math.max(topK * 8, 60);
    const byUrl = new Map<string, number[]>();

    for (const idx of rankedIndices.slice(0, GROUPING_DEPTH)) {
      const url = records[idx].metadata.url;
      const group = byUrl.get(url);

      if (!group) {
        if (byUrl.size >= topK) continue;
        byUrl.set(url, [idx]);
      } else if (group.length < MAX_CHUNKS_PER_URL) {
        group.push(idx);
      }
    }

    const results: Chunk[] = [];

    for (const [url, indices] of byUrl) {
      indices.sort(
        (a, b) =>
          records[a].metadata.chunkIndex - records[b].metadata.chunkIndex,
      );

      const first = records[indices[0]];

      results.push({
        content: indices.map((i) => records[i].content).join('\n\n[…]\n\n'),
        metadata: {
          title: first.metadata.title,
          url,
          contentType: first.metadata.contentType,
        },
      });
    }

    return { results, dimMismatch: false };
  }
}

export default LegalStore;
