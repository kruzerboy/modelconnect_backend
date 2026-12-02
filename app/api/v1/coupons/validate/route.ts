import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { validateCouponSchema } from '@/lib/schemas'
import { handleApiError } from '@/lib/middleware'
import { successResponse } from '@/lib/api-response'
import { parseBody } from '@/lib/route-utils'
import { validateAndCalculateCoupon } from '@/lib/coupons'

export async function POST(request: NextRequest) {
  try {
    const { code, amount, planCode, userId, userRole } = await parseBody(
      request,
      validateCouponSchema
    )

    const db = await connectDb()
    const planCodes = planCode
      ? planCode
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean)
      : []

    const result = await validateAndCalculateCoupon(db, {
      code,
      amount,
      planCodes,
      userId,
      userRole,
    })

    return NextResponse.json(
      successResponse({
        valid: true,
        code: result.code,
        discountType: result.discountType,
        discountValue: result.discountValue,
        discountAmount: result.discountAmount,
        originalAmount: result.originalAmount,
        finalPayable: result.finalPayable,
        isFreePass: result.isFreePass,
        message: result.message,
      })
    )
  } catch (error) {
    return handleApiError(error)
  }
}
