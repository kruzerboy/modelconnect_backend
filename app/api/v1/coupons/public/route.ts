import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { handleApiError } from '@/lib/middleware'
import { successResponse } from '@/lib/api-response'
import { serialize } from '@/lib/route-utils'
import { normalizeCouponRole } from '@/lib/coupons'

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const roleFilter = normalizeCouponRole(searchParams.get('role'))
    const planCodeFilter = searchParams.get('planCode')?.toLowerCase().trim()

    const db = await connectDb()
    const now = new Date()

    const coupons = await db
      .collection('coupons')
      .find({
        active: true,
        isPublic: true,
        discountType: { $ne: 'free_pass' },
      })
      .sort({ createdAt: -1 })
      .toArray()

    const available = coupons
      .filter((c: any) => {
        if (c.expiresAt && new Date(c.expiresAt) < now) return false
        const used = Number(c.usedCount || 0)
        const limit = Number(c.totalUsageLimit || 0)
        if (limit > 0 && used >= limit) return false
        const couponRole = (c.applicableRole || 'all').toString().toLowerCase().trim()
        if (roleFilter && couponRole !== 'all' && couponRole !== roleFilter) return false
        if (planCodeFilter && Array.isArray(c.applicablePlans) && c.applicablePlans.length > 0) {
          const allowed = c.applicablePlans.map((p: unknown) => String(p).toLowerCase().trim())
          if (!allowed.includes('all') && !allowed.includes(planCodeFilter)) return false
        }
        return true
      })
      .map((c: any) => ({
        _id: c._id,
        code: c.code,
        description: c.description || '',
        discountType: c.discountType,
        discountValue: c.discountValue,
        maxDiscountCap: c.maxDiscountCap || 0,
        minOrderAmount: c.minOrderAmount || 0,
        applicableRole: c.applicableRole || 'all',
        applicablePlans: c.applicablePlans || ['all'],
      }))

    return NextResponse.json(
      successResponse(serialize(available)),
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
