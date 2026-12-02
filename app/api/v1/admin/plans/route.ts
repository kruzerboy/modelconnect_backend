import { NextRequest, NextResponse } from 'next/server'
import { connectDb } from '@/lib/db'
import { planSchema } from '@/lib/schemas'
import { handleApiError, requireAdmin } from '@/lib/middleware'
import { successResponse } from '@/lib/api-response'
import { parseBody, serialize } from '@/lib/route-utils'

export async function GET(request: NextRequest) {
  try {
    await requireAdmin(request)
    const db = await connectDb()
    const plans = await db
      .collection('plans')
      .find({})
      .sort({ displayOrder: 1, createdAt: 1 })
      .toArray()

    // Ensure all fields expected by admin panel & mobile app are normalized
    const normalized = plans.map((p) => ({
      ...p,
      monthlyPrice: Number(p.monthlyPrice ?? p.price ?? 0),
      yearlyPrice: Number(p.yearlyPrice ?? (p.monthlyPrice ? p.monthlyPrice * 10 : (p.price ? p.price * 10 : 0))),
      price: Number(p.price ?? p.monthlyPrice ?? 0),
      postLimit: Number(p.postLimit ?? p.includedPosts ?? 0),
      includedPosts: Number(p.includedPosts ?? p.postLimit ?? 0),
      maxTalentsPerPost: Number(p.maxTalentsPerPost ?? 2),
      validityDays: Number(p.validityDays ?? 30),
      appleProductId: p.appleProductId || '',
      targetAudience: p.targetAudience || 'all',
      tagline: p.tagline || '',
    }))

    return NextResponse.json(successResponse(serialize(normalized)))
  } catch (error) {
    return handleApiError(error)
  }
}

export async function POST(request: NextRequest) {
  try {
    await requireAdmin(request)
    const validatedData = await parseBody(request, planSchema)

    const db = await connectDb()
    const finalPrice = Number(validatedData.monthlyPrice ?? validatedData.price ?? 0)
    const finalPosts = Number(validatedData.postLimit ?? validatedData.includedPosts ?? 0)

    const planDoc = {
      ...validatedData,
      price: finalPrice,
      monthlyPrice: finalPrice,
      yearlyPrice: Number(validatedData.yearlyPrice || (finalPrice * 10)),
      includedPosts: finalPosts,
      postLimit: finalPosts,
      validityDays: Number(validatedData.validityDays || 30),
      appleProductId: validatedData.appleProductId || '',
      billingCycle: validatedData.billingCycle || 'monthly',
      targetAudience: validatedData.targetAudience || 'model',
      tagline: validatedData.tagline || '',
      currency: validatedData.currency || 'INR',
      createdAt: new Date(),
      updatedAt: new Date(),
    }

    const result = await db.collection('plans').insertOne(planDoc)

    return NextResponse.json(
      successResponse(
        serialize({ _id: result.insertedId, ...planDoc }),
        'Pricing plan created successfully'
      ),
      { status: 201 }
    )
  } catch (error) {
    return handleApiError(error)
  }
}
