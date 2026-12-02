import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { requireAuth, handleApiError } from '@/lib/middleware'
import { successResponse, ApiError, ERROR_CODES } from '@/lib/api-response'
import { validateAndCalculateCoupon } from '@/lib/coupons'

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request)
    const body = await request.json().catch(() => ({}))
    const { planCode, couponCode } = body

    if (!planCode) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 400, 'planCode is required')
    }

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

    // 3. Handle Free Pass (No Razorpay order needed)
    if (finalPayable === 0) {
      return NextResponse.json(
        successResponse({
          isFreePass: true,
          planName: plan.name,
          planCode: plan.code,
          finalPayable: 0,
          keyId: '',
          orderId: `FREE_${Date.now()}`,
          amountInPaise: 0,
        })
      )
    }

    // 4. Razorpay Credentials (Test keys from ENV or fallback test sandbox in non-prod)
    const isProd = process.env.NODE_ENV === 'production'
    const keyId = process.env.RAZORPAY_KEY_ID || (isProd ? '' : 'rzp_test_bookshoot_demo')
    const keySecret = process.env.RAZORPAY_KEY_SECRET || (isProd ? '' : 'rzp_secret_demo')
    const amountInPaise = finalPayable * 100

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

    let razorpayOrderId = isProd ? '' : `order_test_${Date.now()}`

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
            receipt: `rcpt_${Date.now().toString().slice(-10)}`,
            notes: {
              userId: auth.userId,
              planCode: plan.code,
              couponCode: validatedCoupon?.code || '',
            },
          }),
        })

        if (rzpRes.ok) {
          const rzpData = await rzpRes.json()
          razorpayOrderId = rzpData.id
        } else {
          const errData = await rzpRes.text()
          console.warn('[Razorpay Order Fallback]', errData)
          if (isProd) {
            return NextResponse.json(
              { success: false, message: 'Unable to create Razorpay order right now. Please try again.' },
              { status: 503 }
            )
          }
        }
      } catch (err) {
        console.warn('[Razorpay API Network]', err)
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
        planName: plan.name,
        planCode: plan.code,
        basePrice,
        discountAmount,
        finalPayable,
      })
    )
  } catch (error) {
    return handleApiError(error)
  }
}
