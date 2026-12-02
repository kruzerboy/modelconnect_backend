import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { connectDb } from '@/lib/db'
import { requireAuth, handleApiError } from '@/lib/middleware'
import { successResponse, ApiError, ERROR_CODES } from '@/lib/api-response'
import { objectId } from '@/lib/route-utils'
import { validateAndCalculateCoupon, redeemCoupon } from '@/lib/coupons'

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request)
    const body = await request.json().catch(() => ({}))
    const {
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      planCode,
      couponCode,
    } = body

    if (!planCode) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 400, 'planCode is required')
    }

    const isProd = process.env.NODE_ENV === 'production'
    const keySecret = process.env.RAZORPAY_KEY_SECRET || (isProd ? '' : 'rzp_secret_demo')

    if (isProd) {
      if (!keySecret || keySecret.includes('demo')) {
        return NextResponse.json(
          { success: false, message: 'Razorpay verification key is not configured on the server.' },
          { status: 503 }
        )
      }
      if (
        !razorpayOrderId ||
        !razorpayPaymentId ||
        !razorpaySignature ||
        razorpaySignature === 'simulated_test_sig' ||
        razorpayPaymentId.startsWith('pay_test_')
      ) {
        return NextResponse.json(
          { success: false, message: 'Valid Razorpay payment signature is required in production.' },
          { status: 400 }
        )
      }
    }

    // Verify signature if not simulated test ID
    if (
      razorpayOrderId &&
      razorpayPaymentId &&
      razorpaySignature &&
      process.env.RAZORPAY_KEY_SECRET &&
      !keySecret.includes('demo')
    ) {
      const generatedSignature = crypto
        .createHmac('sha256', keySecret)
        .update(`${razorpayOrderId}|${razorpayPaymentId}`)
        .digest('hex')

      if (generatedSignature !== razorpaySignature) {
        throw new ApiError(
          ERROR_CODES.VALIDATION_ERROR,
          400,
          'Invalid payment signature verification failed'
        )
      }
    }

    const db = await connectDb()

    if (razorpayPaymentId) {
      const existingSub: any = await db.collection('subscriptions').findOne({
        $or: [{ razorpayPaymentId }, { paymentTransactionId: razorpayPaymentId }],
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
            message: 'Payment already verified and plan activated.',
          }),
          { status: 200 }
        )
      }
    }

    // 1. Locate Plan from MongoDB
    const plan: any = await db.collection('plans').findOne({
      code: planCode.toLowerCase(),
      active: { $ne: false },
    })

    if (!plan) {
      throw new ApiError(ERROR_CODES.NOT_FOUND, 404, 'Selected plan not found')
    }

    // 2. Validate Coupon if used (after idempotency check)
    let validatedCoupon = null
    let discountAmount = 0
    if (couponCode && couponCode.trim().length > 0) {
      const couponResult = await validateAndCalculateCoupon(db, {
        code: couponCode,
        amount: plan.price,
        planCodes: [plan.code],
        userId: auth.userId,
        userRole: auth.role,
      })
      discountAmount = couponResult.discountAmount
      validatedCoupon = couponResult.coupon
    }

    const finalPayable = Math.max(0, plan.price - discountAmount)
    const validityDays = plan.validityDays || 30
    const now = new Date()
    const expiresAt = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000)

    // 3. Create active subscription record
    const subscription = {
      userId: auth.userId,
      userRole: auth.role,
      planCode: plan.code,
      planName: plan.name,
      basePrice: plan.price,
      discountAmount,
      finalPayable,
      couponCode: validatedCoupon?.code || null,
      includedPosts: plan.includedPosts || 1,
      maxTalentsPerPost: plan.maxTalentsPerPost || 2,
      paymentGateway: 'razorpay',
      razorpayOrderId: razorpayOrderId || `order_test_${Date.now()}`,
      razorpayPaymentId: razorpayPaymentId || `pay_test_${Date.now()}`,
      razorpaySignature: razorpaySignature || 'simulated_test_sig',
      status: 'active',
      activatedAt: now,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    }

    const subResult = await db.collection('subscriptions').insertOne(subscription)

    if (validatedCoupon) {
      await redeemCoupon(db, validatedCoupon._id, auth.userId)
    }

    // 4. Update user profile with post quota & active plan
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
        paymentId: razorpayPaymentId,
        expiresAt: expiresAt.toISOString(),
        message: 'Payment verified and plan activated successfully!',
      })
    )
  } catch (error) {
    return handleApiError(error)
  }
}
