import { NextRequest, NextResponse } from 'next/server'
import { ObjectId } from 'mongodb'
import { connectDb } from '@/lib/db'
import { requireAuth, handleApiError } from '@/lib/middleware'
import { successResponse, ApiError, ERROR_CODES } from '@/lib/api-response'
import { createNotification } from '@/lib/helpers'
import { serialize } from '@/lib/route-utils'

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request)
    const body = await request.json().catch(() => ({}))

    const recipientId = String(body.recipientId || '').trim()
    const message = String(body.message || '').trim()
    const conversationId = String(body.conversationId || '').trim()

    if (!recipientId) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        400,
        'recipientId is required'
      )
    }

    if (recipientId === String(auth.userId)) {
      throw new ApiError(
        ERROR_CODES.VALIDATION_ERROR,
        400,
        'You cannot send a booking inquiry to yourself'
      )
    }

    const db = await connectDb()

    // Resolve sender name
    let senderName = 'BookShoot Member'
    try {
      const senderQuery = ObjectId.isValid(auth.userId)
        ? { _id: new ObjectId(auth.userId) }
        : { id: auth.userId }
      const senderUser = await db.collection('users').findOne(senderQuery)
      if (senderUser) {
        const full =
          senderUser.fullName ||
          `${senderUser.firstName || ''} ${senderUser.lastName || ''}`.trim()
        if (full) senderName = full
      }
      if (auth.role === 'business') {
        const biz = await db
          .collection('businessProfiles')
          .findOne({ userId: auth.userId })
        if (biz?.companyName) senderName = biz.companyName
      }
    } catch (_) {}

    const inquiryText =
      message ||
      `${senderName} sent you a direct booking inquiry on BookShoot.`

    const inquiryDoc = {
      senderId: String(auth.userId),
      senderName,
      senderRole: auth.role || 'user',
      recipientId,
      conversationId,
      message: inquiryText,
      status: 'sent',
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const result = await db.collection('inquiries').insertOne(inquiryDoc)

    // Trigger both In-App Notification and FCM Push Notification to recipient
    await createNotification(
      db,
      recipientId,
      'booking_inquiry',
      `New Booking Inquiry from ${senderName}`,
      inquiryText.slice(0, 140),
      {
        senderId: String(auth.userId),
        senderName,
        senderRole: String(auth.role || ''),
        conversationId,
        inquiryId: result.insertedId.toString(),
      }
    )

    return NextResponse.json(
      successResponse(
        serialize({ _id: result.insertedId, ...inquiryDoc }),
        'Booking inquiry sent successfully'
      ),
      { status: 201 }
    )
  } catch (error) {
    return handleApiError(error)
  }
}
