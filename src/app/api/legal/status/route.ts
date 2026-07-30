import { NextResponse } from 'next/server';
import { getProgress, getIndexInfo, isIndexing } from '@/lib/legal/indexer';

export async function GET() {
  try {
    return NextResponse.json({
      index: getIndexInfo(),
      progress: getProgress(),
      isIndexing: isIndexing(),
    });
  } catch (error) {
    console.error('Error getting legal status:', error);
    return NextResponse.json(
      { message: 'Failed to get status.' },
      { status: 500 },
    );
  }
}
