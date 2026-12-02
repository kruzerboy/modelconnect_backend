import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { requireAuth, handleApiError } from '@/lib/middleware'
import { checkoutPlanSchema } from '@/lib/schemas'
import { successResponse, ApiError, ERROR_CODES } from '@/lib/api-response'
import { parseBody, objectId } from '@/lib/route-utils'
import { verifyRevenueCatPurchase } from '@/lib/revenuecat'
import { validateAndCalculateCoupon, redeemCoupon } from '@/lib/coupons'

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request)
    const { planCode, couponCode, paymentMethod, paymentTransactionId } =
      await parseBody(request, checkoutPlanSchema)

    const db = await connectDb()

    // 1. Locate Plan from MongoDB
    const plan: any = await db.collection('plans').findOne({
      code: planCode.toLowerCase(),
      active: { $ne: false },
    })

    if (!plan) {
      throw new ApiError(ERROR_CODES.NOT_FOUND, 404, 'Selected plan not found or inactive')
    }

    const basePrice = plan.price
    let discountAmount = 0
    let validatedCoupon = null

    // 2. Validate Coupon if provided
    if (couponCode && couponCode.trim().length > 0) {
      const couponResult = await validateAndCalculateCoupon(db, {
        code: couponCode,
        amount: basePrice,
        planCodes: [plan.code],
        userId: auth.userId,
        userRole: auth.role,
      })
      discountAmount = couponResult.discountAmount
      validatedCoupon = couponResult.coupon
    }

    const finalPayable = Math.max(0, basePrice - discountAmount)
    const validityDays = plan.validityDays || 30

    if (finalPayable > 0 && paymentMethod !== 'apple_iap' && paymentMethod !== 'apple_iap_restore') {
      return NextResponse.json(
        { success: false, message: 'Paid plans must be completed via verified payment gateway.' },
        { status: 402 }
      )
    }

    if (
      process.env.NODE_ENV === 'production' &&
      typeof paymentTransactionId === 'string' &&
      paymentTransactionId.startsWith('apple_iap_sim_')
    ) {
      return NextResponse.json(
        { success: false, message: 'Simulated Apple IAP transactions are not allowed in production.' },
        { status: 400 }
      )
    }

    const isAppleMethod =
      paymentMethod === 'apple_iap' || paymentMethod === 'apple_iap_restore'
    const isSimulatedApple =
      typeof paymentTransactionId === 'string' &&
      paymentTransactionId.startsWith('apple_iap_sim_')

    if (isAppleMethod && !isSimulatedApple) {
      const rcCheck = await verifyRevenueCatPurchase(
        auth.userId,
        [plan.appleProductId, plan.code].filter((v): v is string => Boolean(v)),
        { allowSubscription: true, allowNonSubscription: true }
      )
      if (!rcCheck.verified) {
        return NextResponse.json(
          { success: false, message: rcCheck.reason || 'Apple receipt verification failed.' },
          { status: 402 }
        )
      }
    }

    if (paymentTransactionId) {
      const existingSub: any = await db.collection('subscriptions').findOne({
        paymentTransactionId,
      })
      if (existingSub) {
        return NextResponse.json(
          successResponse({
            subscriptionId: existingSub._id.toString(),
            planName: existingSub.planName,
            planCode: existingSub.planCode,
            postsAdded: existingSub.includedPosts || 0,
            finalAmount: existingSub.finalPayable ?? 0,
            discountApplied: existingSub.discountAmount ?? 0,
            expiresAt: existingSub.expiresAt
              ? new Date(existingSub.expiresAt).toISOString()
              : undefined,
            alreadyProcessed: true,
            message: 'Subscription already activated for this transaction.',
          }),
          { status: 200 }
        )
      }
    }
    const now = new Date()
    const expiresAt = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000)

    // 3. Record Subscription
    const subscription = {
      userId: auth.userId,
      userRole: auth.role,
      planCode: plan.code,
      planName: plan.name,
      basePrice,
      discountAmount,
      finalPayable,
      couponCode: validatedCoupon ? validatedCoupon.code : null,
      includedPosts: plan.includedPosts || 1,
      maxTalentsPerPost: plan.maxTalentsPerPost || 2,
      paymentMethod: paymentMethod || (finalPayable === 0 ? 'free_offer' : 'upi'),
      paymentTransactionId:
        paymentTransactionId ||
        (finalPayable === 0
          ? `FREE_${Date.now()}`
          : `TXN_${Date.now()}_${Math.floor(Math.random() * 10000)}`),
      status: 'active',
      activatedAt: now,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    }

    const subResult = await db.collection('subscriptions').insertOne(subscription)

    // 4. Update coupon usage
    if (validatedCoupon) {
      await redeemCoupon(db, validatedCoupon._id, auth.userId)
    }

    // 5. Update user profile with post quota & plan status
    await db.collection('users').updateOne(
      { _id: objectId(auth.userId) },
      {
        $inc: { availableOpportunityPosts: plan.includedPosts || 1 },
        $set: {
          currentPlan: plan.code,
          currentPlanName: plan.name,
          planValidUntil: expiresAt,
          isSubscribed: true,
          updatedAt: now,
        },
      }
    )

    return NextResponse.json(
      successResponse({
        subscriptionId: subResult.insertedId.toString(),
        planName: plan.name,
        planCode: plan.code,
        postsAdded: plan.includedPosts || 1,
        finalAmount: finalPayable,
        discountApplied: discountAmount,
        expiresAt: expiresAt.toISOString(),
        message:
          finalPayable === 0
            ? 'VIP Free Pass activated! Your post quota is ready.'
            : 'Plan activated successfully! You can now publish casting opportunities.',
      }),
      { status: 201 }
    )
  } catch (error) {
    return handleApiError(error)
  }
}
