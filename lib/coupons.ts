import type { Db } from 'mongodb'
import { ApiError, ERROR_CODES } from '@/lib/api-response'

export interface CouponValidationParams {
  code: string
  amount: number
  planCodes?: string[]
  userId?: string | null
  userRole?: string | null
}

export interface ValidatedCouponResult {
  coupon: any
  code: string
  discountType: 'percentage' | 'flat' | 'free_pass'
  discountValue: number
  discountAmount: number
  originalAmount: number
  finalPayable: number
  isFreePass: boolean
  message: string
}

export function normalizeCouponRole(role?: string | null): 'business' | 'talent' | null {
  if (!role) return null
  const r = role.toLowerCase().trim()
  if (['business', 'owner', 'client', 'production_house', 'studio'].includes(r)) {
    return 'business'
  }
  if (
    ['model', 'talent', 'camera', 'drone', 'editor', 'developer', 'influencer', 'creator'].includes(r)
  ) {
    return 'talent'
  }
  return null
}

/**
 * Validates a promo code against expiry, usage limits, per-user limits,
 * minimum order amount, user role, and plan codes, then calculates the discount.
 */
export async function validateAndCalculateCoupon(
  db: Db,
  params: CouponValidationParams
): Promise<ValidatedCouponResult> {
  const cleanCode = params.code.trim().toUpperCase()
  const amount = Math.max(0, Number(params.amount) || 0)

  const coupon: any = await db.collection('coupons').findOne({
    code: cleanCode,
    active: true,
  })

  if (!coupon) {
    throw new ApiError(ERROR_CODES.NOT_FOUND, 404, 'Invalid or expired promo code')
  }

  if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
    throw new ApiError(
      ERROR_CODES.VALIDATION_ERROR,
      400,
      'This promo code has expired'
    )
  }

  const usedCount = Number(coupon.usedCount || 0)
  const totalLimit = Number(coupon.totalUsageLimit || 0)
  if (totalLimit > 0 && usedCount >= totalLimit) {
    throw new ApiError(
      ERROR_CODES.VALIDATION_ERROR,
      400,
      'This promo code has reached its maximum redemption limit'
    )
  }

  const perUserLimit = Number(coupon.perUserLimit || 1)
  if (params.userId && Array.isArray(coupon.usedByUsers) && perUserLimit > 0) {
    const userUses = coupon.usedByUsers.filter(
      (id: unknown) => String(id) === String(params.userId)
    ).length
    if (userUses >= perUserLimit) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        400,
        'You have already redeemed this promotional offer'
      )
    }
  }

  const minOrderAmount = Number(coupon.minOrderAmount || 0)
  if (minOrderAmount > 0 && amount < minOrderAmount) {
    throw new ApiError(
      ERROR_CODES.VALIDATION_ERROR,
      400,
      `This promo code requires a minimum order amount of ₹${minOrderAmount}`
    )
  }

  const couponRole = (coupon.applicableRole || 'all').toString().toLowerCase().trim()
  const normalizedUserRole = normalizeCouponRole(params.userRole)
  if (couponRole !== 'all' && normalizedUserRole && couponRole !== normalizedUserRole) {
    throw new ApiError(
      ERROR_CODES.VALIDATION_ERROR,
      400,
      couponRole === 'business'
        ? 'This promo code is valid only for Business accounts'
        : 'This promo code is valid only for Talent / Creator accounts'
    )
  }

  const candidatePlans = (params.planCodes || [])
    .map((p) => p.toLowerCase().trim())
    .filter(Boolean)

  if (
    candidatePlans.length > 0 &&
    Array.isArray(coupon.applicablePlans) &&
    coupon.applicablePlans.length > 0
  ) {
    const allowedPlans = coupon.applicablePlans.map((p: unknown) =>
      String(p).toLowerCase().trim()
    )
    if (!allowedPlans.includes('all')) {
      const hasMatch = candidatePlans.some((c) => allowedPlans.includes(c))
      if (!hasMatch) {
        throw new ApiError(
          ERROR_CODES.VALIDATION_ERROR,
          400,
          'This promo code is not applicable to the selected plan'
        )
      }
    }
  }

  let discountAmount = 0
  if (coupon.discountType === 'free_pass') {
    discountAmount = amount
  } else if (coupon.discountType === 'percentage') {
    discountAmount = (amount * Number(coupon.discountValue || 0)) / 100
    const cap = Number(coupon.maxDiscountCap || 0)
    if (cap > 0) {
      discountAmount = Math.min(discountAmount, cap)
    }
  } else if (coupon.discountType === 'flat') {
    discountAmount = Math.min(Number(coupon.discountValue || 0), amount)
  }

  discountAmount = Math.round(Math.max(0, Math.min(discountAmount, amount)))
  const finalPayable = Math.max(0, amount - discountAmount)
  const isFreePass = finalPayable === 0

  return {
    coupon,
    code: coupon.code,
    discountType: coupon.discountType,
    discountValue: Number(coupon.discountValue || 0),
    discountAmount,
    originalAmount: amount,
    finalPayable,
    isFreePass,
    message: isFreePass
      ? '100% Free Special Offer Applied!'
      : `Promo code applied! You saved ₹${discountAmount}`,
  }
}

export function getSpotlightPlanCodes(plan: any, durationDays: number): string[] {
  const codes = [
    plan?.code,
    plan?.planId,
    plan?._id ? String(plan._id) : null,
    'spotlight',
    `spotlight_${durationDays}`,
    `spotlight_${durationDays}_days`,
  ]
  return codes.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
}

export async function redeemCoupon(db: Db, couponId: any, userId: string): Promise<void> {
  await db.collection('coupons').updateOne(
    { _id: couponId },
    {
      $inc: { usedCount: 1 },
      $push: { usedByUsers: userId as any },
      $set: { updatedAt: new Date() },
    }
  )
}
