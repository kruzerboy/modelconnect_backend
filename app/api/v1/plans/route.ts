import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { handleApiError } from '@/lib/middleware'
import { successResponse } from '@/lib/api-response'
import { serialize } from '@/lib/route-utils'

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const targetAudience = searchParams.get('targetAudience')

    const db = await connectDb()
    const plansCollection = db.collection('plans')

    const query: Record<string, unknown> = { active: { $ne: false } }
    if (targetAudience && targetAudience !== 'all') {
      const normalized = targetAudience.toLowerCase().trim()
      if (['model', 'talent', 'camera', 'drone', 'editor', 'developer', 'influencer'].includes(normalized)) {
        // Return plans for the specific role OR general talent/all plans
        query.targetAudience = { $in: [normalized, 'talent', 'all'] }
      } else {
        query.targetAudience = { $in: [normalized, 'all'] }
      }
    }

    const plans = await plansCollection
      .find(query)
      .sort({ displayOrder: 1, createdAt: 1 })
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
