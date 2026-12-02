import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { requireAuth, handleApiError } from '@/lib/middleware'
import { successResponse, ApiError, ERROR_CODES } from '@/lib/api-response'
import { getSpotlightPlanCodes, validateAndCalculateCoupon } from '@/lib/coupons'

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request)
    const body = await request.json().catch(() => ({}))
    const durationDays = Number(body.durationDays)
    const discipline = body.discipline || 'model'
    const couponCode = typeof body.couponCode === 'string' ? body.couponCode.trim() : ''

    if (!durationDays || durationDays <= 0) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 400, 'durationDays is required')
    }

    // Look up dynamic price strictly from spotlightPlans collection
    const db = await connectDb()
    const dynamicPlan = await db.collection('spotlightPlans').findOne({
      durationDays,
      active: { $ne: false },
    })

    if (!dynamicPlan || dynamicPlan.price == null) {
      throw new ApiError(ERROR_CODES.NOT_FOUND, 404, 'Selected spotlight plan not found or inactive')
    }

    const basePrice = Number(dynamicPlan.price)
    let discountAmount = 0
    let validatedCoupon = null

    if (couponCode.length > 0) {
      const couponResult = await validateAndCalculateCoupon(db, {
        code: couponCode,
        amount: basePrice,
        planCodes: getSpotlightPlanCodes(dynamicPlan, durationDays),
        userId: auth.userId,
        userRole: auth.role,
      })
      discountAmount = couponResult.discountAmount
      validatedCoupon = couponResult.coupon
    }

    const amountInRupees = Math.max(0, basePrice - discountAmount)

    if (amountInRupees === 0) {
      return NextResponse.json(
        successResponse({
          isFreePass: true,
          keyId: '',
          orderId: `FREE_SPOTLIGHT_${Date.now()}`,
          amountInPaise: 0,
          currency: 'INR',
          basePrice,
          discountAmount,
          amountInRupees: 0,
          discipline,
          durationDays,
        })
      )
    }

    const amountInPaise = amountInRupees * 100

    const isProd = process.env.NODE_ENV === 'production'
    const keyId = process.env.RAZORPAY_KEY_ID || (isProd ? '' : 'rzp_test_bookshoot_demo')
    const keySecret = process.env.RAZORPAY_KEY_SECRET || (isProd ? '' : 'rzp_secret_demo')

    const isLiveKey =
      Boolean(process.env.RAZORPAY_KEY_ID) &&
      Boolean(process.env.RAZORPAY_KEY_SECRET) &&
      !process.env.RAZORPAY_KEY_ID!.includes('demo')

    if (isProd && !isLiveKey) {
      return NextResponse.json(
        { success: false, message: 'Payment gateway is not configured on the server.' },
        { status: 503 }
      )
    }

    let razorpayOrderId = isProd ? '' : `order_spotlight_${Date.now()}`

    // Attempt live Razorpay API order creation if configured
    if (isLiveKey) {
      try {
        const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64')
        const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${authHeader}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: amountInPaise,
            currency: 'INR',
            receipt: `spotlight_${Date.now().toString().slice(-10)}`,
            notes: {
              userId: auth.userId,
              discipline,
              durationDays,
              type: 'featured_spotlight',
            },
          }),
        })

        if (rzpRes.ok) {
          const rzpData = await rzpRes.json()
          razorpayOrderId = rzpData.id
        } else {
          const errData = await rzpRes.text()
          console.warn('[Razorpay Spotlight Order Error]', errData)
          if (isProd) {
            return NextResponse.json(
              { success: false, message: 'Unable to create Razorpay order right now. Please try again.' },
              { status: 503 }
            )
          }
        }
      } catch (err) {
        console.warn('[Razorpay Spotlight Network Error]', err)
        if (isProd) {
          return NextResponse.json(
            { success: false, message: 'Payment gateway network error. Please try again.' },
            { status: 503 }
          )
        }
      }
    }

    return NextResponse.json(
      successResponse({
        isFreePass: false,
        keyId,
        orderId: razorpayOrderId,
        amountInPaise,
        currency: 'INR',
        basePrice,
        discountAmount,
        couponCode: validatedCoupon?.code || null,
        amountInRupees,
        discipline,
        durationDays,
      })
    )
  } catch (error) {
    return handleApiError(error)
  }
}
