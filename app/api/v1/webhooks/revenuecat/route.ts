import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { ObjectId } from 'mongodb'

/**
 * RevenueCat Webhook Handler
 * Endpoint: POST /api/v1/webhooks/revenuecat
 *
 * Dynamically maps purchased Apple product IDs against MongoDB `plans`
 * (or `spotlightPlans`) and enforces event idempotency.
 */
export async function POST(request: NextRequest) {
  try {
    // 1. Optional Secret Verification
    const webhookSecret = process.env.REVENUECAT_WEBHOOK_SECRET
    if (webhookSecret && webhookSecret.trim().length > 0) {
      const authHeader = request.headers.get('authorization') || ''
      const token = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : authHeader.trim()

      if (token !== webhookSecret.trim()) {
        console.warn('[RevenueCat Webhook] Unauthorized attempt with invalid token')
        return NextResponse.json(
          { error: 'Unauthorized webhook request' },
          { status: 401 }
        )
      }
    }

    const body = await request.json().catch(() => null)
    if (!body || !body.event) {
      return NextResponse.json(
        { error: 'Missing or malformed event payload' },
        { status: 400 }
      )
    }

    const { event } = body
    const eventType = String(event.type || '')
    const appUserId = String(event.app_user_id || '').trim()
    const eventId = event.id ? String(event.id) : ''

    console.log(`[RevenueCat Webhook] Received event: ${eventType} for user: ${appUserId}`)

    // 2. Acknowledge Test Event from Dashboard
    if (eventType === 'TEST') {
      return NextResponse.json({
        received: true,
        message: 'RevenueCat test webhook connection successful!',
      })
    }

    if (!appUserId) {
      return NextResponse.json({ received: true, note: 'No app_user_id provided' })
    }

    const db = await connectDb()

    // Idempotency guard for duplicate webhook deliveries
    if (eventId) {
      const duplicateSub = await db
        .collection('subscriptions')
        .findOne({ revenueCatEventId: eventId })
      const duplicateFeat = await db
        .collection('featuredApplications')
        .findOne({ revenueCatEventId: eventId })
      if (duplicateSub || duplicateFeat) {
        return NextResponse.json({ received: true, duplicate: true })
      }
    }

    // 3. Find User
    let userQuery: any = {}
    if (ObjectId.isValid(appUserId)) {
      userQuery = { _id: new ObjectId(appUserId) }
    } else {
      userQuery = {
        $or: [
          { email: appUserId.toLowerCase() },
          { phone: appUserId },
          { phoneNumber: appUserId },
        ],
      }
    }

    const user = await db.collection('users').findOne(userQuery)
    if (!user) {
      console.warn(`[RevenueCat Webhook] User not found for app_user_id: ${appUserId}`)
      return NextResponse.json({ received: true, warning: 'User not found' })
    }

    const userIdStr = user._id.toString()
    const now = new Date()
    const productId = String(event.product_id || '').trim()
    const normalizedProd = productId.toLowerCase()

    // Dynamic lookup in MongoDB `plans` collection
    const dbPlan = productId
      ? await db.collection('plans').findOne({
          $or: [
            { appleProductId: productId },
            { code: normalizedProd },
          ],
        })
      : null

    const validityDays = Number(dbPlan?.validityDays || 30)
    const expiresAt = event.expiration_at_ms
      ? new Date(event.expiration_at_ms)
      : new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000)

    const resolvedPlanCode = dbPlan?.code || productId || 'subscription'
    const resolvedPlanName =
      dbPlan?.name ||
      (user.role === 'business' ? 'Studio Pro Plan' : 'Talent Pro Plan')

    // 4. Handle Subscription / Purchase Lifecycle Events
    if (
      eventType === 'INITIAL_PURCHASE' ||
      eventType === 'RENEWAL' ||
      eventType === 'UNCANCELLATION' ||
      eventType === 'NON_RENEWING_PURCHASE' ||
      eventType === 'PRODUCT_CHANGE'
    ) {
      const txnId = event.transaction_id ? String(event.transaction_id) : ''

      // Check if this Apple transaction was already credited by client checkout call
      if (txnId) {
        const existingTx = await db.collection('subscriptions').findOne({
          paymentTransactionId: txnId,
        })
        if (existingTx) {
          await db.collection('subscriptions').updateOne(
            { _id: existingTx._id },
            {
              $set: {
                revenueCatEventId: eventId || existingTx.revenueCatEventId,
                originalTransactionId: event.original_transaction_id,
                expiresAt,
                updatedAt: now,
              },
            }
          )
          return NextResponse.json({
            received: true,
            eventType,
            userId: userIdStr,
            alreadyCredited: true,
          })
        }
      }

      const postsToAdd =
        eventType === 'INITIAL_PURCHASE' || eventType === 'NON_RENEWING_PURCHASE'
          ? Number(dbPlan?.includedPosts ?? dbPlan?.postLimit ?? 0)
          : 0

      await db.collection('users').updateOne(
        { _id: user._id },
        {
          ...(postsToAdd > 0
            ? { $inc: { availableOpportunityPosts: postsToAdd } }
            : {}),
          $set: {
            isSubscribed: true,
            currentPlan: resolvedPlanCode,
            currentPlanName: resolvedPlanName,
            planValidUntil: expiresAt,
            updatedAt: now,
          },
        }
      )

      await db.collection('subscriptions').insertOne({
        userId: userIdStr,
        userRole: user.role || 'owner',
        planCode: resolvedPlanCode,
        planName: resolvedPlanName,
        basePrice: Number(event.price_in_purchased_currency || dbPlan?.price || 0),
        currency: event.currency || 'INR',
        includedPosts: Number(dbPlan?.includedPosts ?? dbPlan?.postLimit ?? 0),
        paymentMethod: 'apple_iap',
        paymentTransactionId: txnId || `RC_${Date.now()}`,
        originalTransactionId: event.original_transaction_id,
        revenueCatEventId: eventId || undefined,
        status: 'active',
        store: event.store || 'APP_STORE',
        environment: event.environment || 'SANDBOX',
        activatedAt: now,
        expiresAt,
        createdAt: now,
        updatedAt: now,
      })

      console.log(
        `[RevenueCat Webhook] Activated "${resolvedPlanCode}" for user ${userIdStr}`
      )
    } else if (eventType === 'EXPIRATION') {
      await db.collection('users').updateOne(
        { _id: user._id },
        {
          $set: {
            isSubscribed: false,
            updatedAt: now,
          },
        }
      )

      await db.collection('subscriptions').updateMany(
        { userId: userIdStr, status: 'active' },
        {
          $set: {
            status: 'expired',
            updatedAt: now,
          },
        }
      )

      console.log(`[RevenueCat Webhook] Subscription expired for user ${userIdStr}`)
    } else if (eventType === 'CANCELLATION') {
      console.log(
        `[RevenueCat Webhook] User ${userIdStr} cancelled auto-renewal. Access valid until ${expiresAt}`
      )
    }

    return NextResponse.json({
      received: true,
      eventType,
      userId: userIdStr,
    })
  } catch (error: any) {
    console.error('[RevenueCat Webhook] Internal Error:', error)
    return NextResponse.json(
      { error: 'Webhook processing failed', details: error.message },
      { status: 500 }
    )
  }
}
