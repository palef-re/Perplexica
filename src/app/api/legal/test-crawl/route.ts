import { NextResponse } from 'next/server';
import ModelRegistry from '@/lib/models/registry';
import { isIndexing } from '@/lib/legal/indexer';
import { runTestCrawl } from '@/lib/legal/testCrawl';
import BaseEmbedding from '@/lib/models/base/embedding';

export const maxDuration = 300;

export async function POST(req: Request) {
  try {
    if (isIndexing()) {
      return NextResponse.json(
        { message: 'A full crawl is already in progress.' },
        { status: 409 },
      );
    }

    const body = await req.json().catch(() => ({}));
    const { embeddingModelKey, embeddingModelProviderId } = body;

    // The embedding check is optional — a test crawl is still useful for
    // verifying site access before any model has been configured.
    let embeddingModel: BaseEmbedding<any> | null = null;

    if (embeddingModelKey && embeddingModelProviderId) {
      try {
        embeddingModel = await new ModelRegistry().loadEmbeddingModel(
          embeddingModelProviderId,
          embeddingModelKey,
        );
      } catch (err) {
        console.error(
          '[Legal Test Crawl] Could not load embedding model:',
          err,
        );
      }
    }

    const report = await runTestCrawl(embeddingModel);

    return NextResponse.json(report);
  } catch (error) {
    console.error('Error running legal test crawl:', error);
    return NextResponse.json(
      { message: 'Failed to run test crawl.' },
      { status: 500 },
    );
  }
}
