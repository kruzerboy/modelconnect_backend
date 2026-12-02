import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { handleApiError } from '@/lib/middleware'
import { successResponse, ApiError, ERROR_CODES } from '@/lib/api-response'
import { parseBody, serialize, objectId } from '@/lib/route-utils'

import { requireAuth } from '@/lib/middleware'
import { verifyRevenueCatPurchase } from '@/lib/revenuecat'
import { getSpotlightPlanCodes, validateAndCalculateCoupon, redeemCoupon } from '@/lib/coupons'

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request)

    const body = await request.json()
    const db = await connectDb()
    const appsCollection = db.collection('featuredApplications')

    const duration = Number(body.durationDays)
    if (!duration || duration <= 0) {
      throw new ApiError(ERROR_CODES.VALIDATION_ERROR, 400, 'durationDays is required')
    }

    const dynamicPlan = await db.collection('spotlightPlans').findOne({
      durationDays: duration,
      active: { $ne: false },
    })
    if (!dynamicPlan) {
      throw new ApiError(ERROR_CODES.NOT_FOUND, 404, 'Selected spotlight plan not found or inactive')
    }

    const expiryDate = new Date(Date.now() + duration * 24 * 60 * 60 * 1000)
    const isApplePurchase =
      body.paymentMethod === 'apple_iap' ||
      body.transactionId?.startsWith('apple_iap_')
    const isSimulatedApple =
      typeof body.transactionId === 'string' &&
      body.transactionId.startsWith('apple_iap_sim_')

    if (process.env.NODE_ENV === 'production' && isSimulatedApple) {
      return NextResponse.json(
        { success: false, message: 'Simulated Apple IAP transactions are not allowed in production.' },
        { status: 400 }
      )
    }

    if (body.transactionId) {
      const existingApp: any = await appsCollection.findOne({
        transactionId: body.transactionId,
      })
      if (existingApp) {
        return NextResponse.json({
          success: true,
          alreadyProcessed: true,
          applicationId: existingApp._id.toString(),
          status: existingApp.status,
          expiryDate: existingApp.expiryDate,
        })
      }
    }

    const basePrice = Number(dynamicPlan.price ?? 0)
    let discountAmount = 0
    let validatedCoupon = null
    if (!isApplePurchase && typeof body.couponCode === 'string' && body.couponCode.trim().length > 0) {
      const couponResult = await validateAndCalculateCoupon(db, {
        code: body.couponCode,
        amount: basePrice,
        planCodes: getSpotlightPlanCodes(dynamicPlan, duration),
        userId: auth.userId,
        userRole: auth.role,
      })
      discountAmount = couponResult.discountAmount
      validatedCoupon = couponResult.coupon
    }

    const finalPayable = Math.max(0, basePrice - discountAmount)
    const isVerifiedFreePass = !isApplePurchase && finalPayable === 0

    if (isApplePurchase && !isSimulatedApple) {
      const rcCheck = await verifyRevenueCatPurchase(
        auth.userId,
        [dynamicPlan?.appleProductId, dynamicPlan?.code, body.planId].filter(
          (v): v is string => Boolean(v)
        ),
        { allowSubscription: true, allowNonSubscription: true }
      )
      if (!rcCheck.verified) {
        return NextResponse.json(
          { success: false, message: rcCheck.reason || 'Apple receipt verification failed.' },
          { status: 402 }
        )
      }
    }

    if (finalPayable > 0 && !isApplePurchase) {
      return NextResponse.json(
        { success: false, message: 'Paid spotlight upgrades must be completed via verified payment gateway.' },
        { status: 402 }
      )
    }

    const isAutoActivate = isApplePurchase || isVerifiedFreePass
    const effectiveUserId = auth.userId
    const appDoc = {
      userId: effectiveUserId,
      discipline: body.discipline || 'model',
      durationDays: duration,
      basePrice,
      discountAmount,
      amountPaid: isApplePurchase ? basePrice : finalPayable,
      couponCode: validatedCoupon?.code || null,
      paymentMethod: isApplePurchase
        ? 'apple_iap'
        : (isVerifiedFreePass ? 'free_pass' : (body.paymentMethod || 'upi_direct')),
      transactionId:
        body.transactionId ||
        (isVerifiedFreePass ? `FREE_SPOTLIGHT_${Date.now()}` : `TXN_${Date.now()}`),
      pitchNotes: body.pitchNotes || '',
      badgeRequested: body.badgeRequested || 'VERIFIED PRO',
      status: isAutoActivate ? 'approved' : 'pending_review',
      expiryDate,
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const result = await appsCollection.insertOne(appDoc)

    if (validatedCoupon) {
      await redeemCoupon(db, validatedCoupon._id, effectiveUserId)
    }

    if (effectiveUserId) {
      const userMatch = [
        { userId: effectiveUserId },
        { userId: objectId(effectiveUserId) },
      ]

      if (isAutoActivate) {
        const featuredCollection = db.collection('featuredProfiles')
        await featuredCollection.findOneAndUpdate(
          { userId: effectiveUserId },
          {
            $set: {
              userId: effectiveUserId,
              slotOrder: 1,
              role: body.discipline || 'model',
              durationDays: duration,
              expiryDate,
              badge: body.badgeRequested || 'VERIFIED PRO',
              active: true,
              updatedAt: new Date(),
            },
            $setOnInsert: { createdAt: new Date() },
          },
          { upsert: true }
        )

        const activeUpdate = {
          isFeatured: true,
          isSpotlight: true,
          spotlightActive: true,
          spotlightStatus: 'active',
          isSpotlightPending: false,
          spotlightExpiresAt: expiryDate,
          spotlightDurationDays: duration,
          spotlightBadge: body.badgeRequested || 'VERIFIED PRO',
          spotlightSlot: 1,
          updatedAt: new Date(),
        }
        await Promise.all([
          db.collection('modelProfiles').updateMany({ $or: userMatch as any }, { $set: activeUpdate }),
          db.collection('businessProfiles').updateMany({ $or: userMatch as any }, { $set: activeUpdate }),
        ])
      } else {
        const pendingUpdate = {
          isSpotlightPending: true,
          spotlightStatus: 'pending_review',
          spotlightDurationDays: duration,
          spotlightBadge: body.badgeRequested || 'VERIFIED PRO',
          updatedAt: new Date(),
        }
        await Promise.all([
          db.collection('modelProfiles').updateMany({ $or: userMatch as any }, { $set: pendingUpdate }),
          db.collection('businessProfiles').updateMany({ $or: userMatch as any }, { $set: pendingUpdate }),
        ])
      }
    }

    return NextResponse.json(
      successResponse(
        serialize({ _id: result.insertedId, ...appDoc }),
        isAutoActivate
          ? 'Spotlight activated successfully'
          : 'Spotlight application submitted successfully for curation'
      ),
      { status: 201 }
    )
  } catch (error) {
    return handleApiError(error)
  }
}
