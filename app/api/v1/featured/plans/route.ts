import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { handleApiError } from '@/lib/middleware'
import { successResponse } from '@/lib/api-response'
import { serialize } from '@/lib/route-utils'

export async function GET(request: NextRequest) {
  try {
    const db = await connectDb()
    const collection = db.collection('spotlightPlans')

    const plans = await collection
      .find({ active: { $ne: false } })
      .sort({ displayOrder: 1, durationDays: 1 })
      .toArray()

    return NextResponse.json(
      successResponse(serialize(plans)),
      {
        headers: {
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        },
      }
    )
  } catch (error) {
    return handleApiError(error)
  }
}
