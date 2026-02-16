import { NextResponse } from 'next/server';
import { getProgress, getIndexInfo } from '@/lib/legal/indexer';

export async function GET() {
  try {
    const progress = getProgress();
    const indexInfo = getIndexInfo();

    return NextResponse.json({
      index: indexInfo,
      progress,
    });
  } catch (error) {
    console.error('Error getting legal status:', error);
    return NextResponse.json(
      { message: 'Failed to get status.' },
      { status: 500 },
    );
  }
}
