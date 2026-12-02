import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { connectDb } from '@/lib/db'
import { requireAuth, handleApiError } from '@/lib/middleware'
import { successResponse, ApiError, ERROR_CODES } from '@/lib/api-response'
import { serialize, objectId } from '@/lib/route-utils'
import { getSpotlightPlanCodes, validateAndCalculateCoupon, redeemCoupon } from '@/lib/coupons'

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request)
    const body = await request.json().catch(() => ({}))
    const {
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      discipline,
      durationDays,
      pitchNotes,
      badgeRequested,
      couponCode,
    } = body

    const keySecret = process.env.RAZORPAY_KEY_SECRET || ''
    const isProd = process.env.NODE_ENV === 'production'

    const isSimulatedOrApple =
      razorpaySignature === 'apple_iap_verified' ||
      (!isProd && razorpaySignature === 'simulated_sig') ||
      razorpayPaymentId?.startsWith('pay_apple_') ||
      (!isProd && razorpayPaymentId?.startsWith('pay_sim_'))

    if (isProd && !isSimulatedOrApple) {
      if (!keySecret || keySecret.includes('demo')) {
        return NextResponse.json(
          { success: false, message: 'Razorpay verification key is not configured on the server.' },
          { status: 503 }
        )
      }
      if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
        return NextResponse.json(
          { success: false, message: 'Valid Razorpay payment signature is required in production.' },
          { status: 400 }
        )
      }
    }

    // Verify signature if live key is configured and not an Apple IAP / simulated bypass
    if (
      !isSimulatedOrApple &&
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
          'Invalid Razorpay payment signature verification failed'
        )
      }
    }

    const duration = Number(durationDays)
    if (!duration || duration <= 0) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 400, 'durationDays is required')
    }

    const db = await connectDb()
    const appsCollection = db.collection('featuredApplications')
    const featuredCollection = db.collection('featuredProfiles')

    if (razorpayPaymentId) {
      const existingApp: any = await appsCollection.findOne({
        transactionId: razorpayPaymentId,
      })
      if (existingApp) {
        return NextResponse.json({
          success: true,
          alreadyProcessed: true,
          message: 'Payment verified and profile featured status activated.',
          applicationId: existingApp._id.toString(),
        })
      }
    }

    const dynamicPlan = await db.collection('spotlightPlans').findOne({
      durationDays: duration,
      active: { $ne: false },
    })
    if (!dynamicPlan || dynamicPlan.price == null) {
      throw new ApiError(ERROR_CODES.NOT_FOUND, 404, 'Selected spotlight plan not found or inactive')
    }

    const basePrice = Number(dynamicPlan.price)
    let discountAmount = 0
    let validatedCoupon = null
    if (typeof couponCode === 'string' && couponCode.trim().length > 0) {
      const couponResult = await validateAndCalculateCoupon(db, {
        code: couponCode,
        amount: basePrice,
        planCodes: getSpotlightPlanCodes(dynamicPlan, duration),
        userId: auth.userId,
        userRole: auth.role,
      })
      discountAmount = couponResult.discountAmount
      validatedCoupon = couponResult.coupon
    }

    const amountPaid = Math.max(0, basePrice - discountAmount)
    const expiryDate = new Date(Date.now() + duration * 24 * 60 * 60 * 1000)

    const appDoc = {
      userId: auth.userId,
      discipline: discipline || 'model',
      durationDays: duration,
      basePrice,
      discountAmount,
      amountPaid,
      couponCode: validatedCoupon?.code || null,
      paymentMethod: 'razorpay',
      razorpayOrderId,
      razorpayPaymentId,
      transactionId: razorpayPaymentId || `TXN_${Date.now()}`,
      pitchNotes: pitchNotes || '',
      badgeRequested: badgeRequested || 'VERIFIED PRO',
      status: 'approved',
      approvedAt: new Date(),
      expiryDate,
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const result = await appsCollection.insertOne(appDoc)

    if (validatedCoupon) {
      await redeemCoupon(db, validatedCoupon._id, auth.userId)
    }

    // Immediately activate profile in featuredProfiles spotlight carousel
    await featuredCollection.findOneAndUpdate(
      { userId: auth.userId },
      {
        $set: {
          userId: auth.userId,
          slotOrder: 1,
          role: discipline || 'model',
          durationDays: duration,
          expiryDate,
          badge: badgeRequested || 'VERIFIED PRO',
          active: true,
          updatedAt: new Date(),
        },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true }
    )

    // Update modelProfiles or businessProfiles with active spotlight status
    const userMatch = [
      { userId: auth.userId },
      { userId: objectId(auth.userId) },
    ]
    const updatePayload = {
      isFeatured: true,
      isSpotlight: true,
      spotlightActive: true,
      spotlightStatus: 'active',
      isSpotlightPending: false,
      spotlightExpiresAt: expiryDate,
      spotlightDurationDays: duration,
      spotlightBadge: badgeRequested || 'VERIFIED PRO',
      spotlightSlot: 1,
      updatedAt: new Date(),
    }
    await Promise.all([
      db.collection('modelProfiles').updateMany({ $or: userMatch as any }, { $set: updatePayload }),
      db.collection('businessProfiles').updateMany({ $or: userMatch as any }, { $set: updatePayload }),
    ])

    return NextResponse.json(
      successResponse(
        serialize({
          _id: result.insertedId,
          ...appDoc,
          isFeatured: true,
          spotlightExpiresAt: expiryDate,
        }),
        'Payment verified and Spotlight activated successfully'
      )
    )
  } catch (error) {
    return handleApiError(error)
  }
}
