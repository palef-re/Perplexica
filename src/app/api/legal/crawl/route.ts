import { NextResponse } from 'next/server';
import ModelRegistry from '@/lib/models/registry';
import { startBuildInBackground } from '@/lib/legal/indexer';

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { embeddingModelKey, embeddingModelProviderId } = body;

    if (!embeddingModelKey || !embeddingModelProviderId) {
      return NextResponse.json(
        { message: 'Missing embedding model key or provider ID.' },
        { status: 400 },
      );
    }

    const registry = new ModelRegistry();
    const embeddingModel = await registry.loadEmbeddingModel(
      embeddingModelProviderId,
      embeddingModelKey,
    );

    const started = startBuildInBackground(embeddingModel, embeddingModelKey);

    if (!started) {
      return NextResponse.json(
        { message: 'A crawl is already in progress.' },
        { status: 409 },
      );
    }

    return NextResponse.json({
      message: 'Crawl started successfully.',
      status: 'crawling',
    });
  } catch (error) {
    console.error('Error starting legal crawl:', error);
    return NextResponse.json(
      { message: 'Failed to start crawl.' },
      { status: 500 },
    );
  }
}
