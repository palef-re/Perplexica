import BaseEmbedding from '../models/base/embedding';
import computeSimilarity from '../utils/computeSimilarity';
import { Chunk } from '../types';
import { hashObj } from '../serverUtils';
import { loadIndex } from './indexer';
import { IndexedChunk } from './types';

type LegalStoreParams = {
  embeddingModel: BaseEmbedding<any>;
};

class LegalStore {
  private embeddingModel: BaseEmbedding<any>;
  private records: IndexedChunk[] = [];
  private loaded: boolean = false;

  constructor(params: LegalStoreParams) {
    this.embeddingModel = params.embeddingModel;
    this.initializeStore();
  }

  private initializeStore() {
    const index = loadIndex();

    if (!index) {
      console.warn(
        '[LegalStore] No legal index found. Run a crawl first.',
      );
      return;
    }

    this.records = index.chunks;
    this.loaded = true;

    console.log(
      `[LegalStore] Loaded ${this.records.length} chunks from legal index`,
    );
  }

  isAvailable(): boolean {
    return this.loaded && this.records.length > 0;
  }

  async query(queries: string[], topK: number = 15): Promise<Chunk[]> {
    if (!this.isAvailable()) {
      return [];
    }

    const queryEmbeddings = await this.embeddingModel.embedText(queries);

    const results: { chunk: Chunk; score: number }[][] = [];
    const hashResults: string[][] = [];

    for (const queryEmbedding of queryEmbeddings) {
      const similarities = this.records
        .map((record) => {
          return {
            chunk: {
              content: record.content,
              metadata: {
                title: record.metadata.title,
                url: record.metadata.url,
                contentType: record.metadata.contentType,
                chunkIndex: record.metadata.chunkIndex,
                totalChunks: record.metadata.totalChunks,
              },
            } as Chunk,
            score: computeSimilarity(queryEmbedding, record.embedding),
          };
        })
        .sort((a, b) => b.score - a.score);

      results.push(similarities);
      hashResults.push(similarities.map((s) => hashObj(s)));
    }

    // Reciprocal Rank Fusion across multiple queries
    const chunkMap: Map<string, Chunk> = new Map();
    const scoreMap: Map<string, number> = new Map();
    const k = 60;

    for (let i = 0; i < results.length; i++) {
      for (let j = 0; j < results[i].length; j++) {
        const chunkHash = hashResults[i][j];

        chunkMap.set(chunkHash, results[i][j].chunk);
        scoreMap.set(
          chunkHash,
          (scoreMap.get(chunkHash) || 0) + results[i][j].score / (j + 1 + k),
        );
      }
    }

    const finalResults = Array.from(scoreMap.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([chunkHash]) => chunkMap.get(chunkHash)!);

    // Deduplicate by URL, merging content from same source
    const seenUrls = new Map<string, number>();
    const deduped: Chunk[] = [];

    for (const chunk of finalResults.slice(0, topK * 2)) {
      const url = chunk.metadata.url;

      if (!seenUrls.has(url)) {
        seenUrls.set(url, deduped.length);
        deduped.push({ ...chunk });
      } else {
        const existingIdx = seenUrls.get(url)!;
        deduped[existingIdx].content += `\n\n${chunk.content}`;
      }

      if (deduped.length >= topK) break;
    }

    return deduped;
  }
}

export default LegalStore;
