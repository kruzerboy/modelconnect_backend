import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { couponSchema } from '@/lib/schemas'
import { handleApiError, requireAdmin } from '@/lib/middleware'
import { successResponse } from '@/lib/api-response'
import { parseBody, serialize } from '@/lib/route-utils'

export async function GET(request: NextRequest) {
  try {
    await requireAdmin(request)
    const db = await connectDb()
    const couponsCollection = db.collection('coupons')

    const coupons = await couponsCollection
      .find({})
      .sort({ createdAt: -1 })
      .toArray()

    return NextResponse.json(successResponse(serialize(coupons)))
  } catch (error) {
    return handleApiError(error)
  }
}

export async function POST(request: NextRequest) {
  try {
    await requireAdmin(request)
    const validatedData = await parseBody(request, couponSchema)

    const db = await connectDb()
    const couponDoc = {
      ...validatedData,
      usedCount: 0,
      usedByUsers: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const result = await db.collection('coupons').insertOne(couponDoc)

    return NextResponse.json(
      successResponse(
        serialize({ _id: result.insertedId, ...couponDoc }),
        'Promo code created successfully'
      ),
      { status: 201 }
    )
  } catch (error) {
    return handleApiError(error)
  }
}
