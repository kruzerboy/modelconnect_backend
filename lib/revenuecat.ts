export interface RevenueCatVerifyResult {
  verified: boolean
  skipped?: boolean
  matchedProductId?: string
  reason?: string
}

/**
 * Verifies an Apple IAP purchase / active entitlement with RevenueCat REST API v1
 * when REVENUECAT_SECRET_KEY is configured in environment variables.
 */
export async function verifyRevenueCatPurchase(
  appUserId: string,
  candidateProductIds: string[] = [],
  options: { allowSubscription?: boolean; allowNonSubscription?: boolean } = {
    allowSubscription: true,
    allowNonSubscription: true,
  }
): Promise<RevenueCatVerifyResult> {
  const secretKey = process.env.REVENUECAT_SECRET_KEY?.trim()
  if (!secretKey) {
    console.warn(
      '[RevenueCat] REVENUECAT_SECRET_KEY not configured; skipping server-side subscriber check.'
    )
    return { verified: true, skipped: true }
  }

  try {
    const res = await fetch(
      `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId)}`,
      {
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
      }
    )

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      console.warn(`[RevenueCat] Subscriber lookup failed (${res.status}): ${errText}`)
      return {
        verified: false,
        reason: `Unable to verify Apple purchase with RevenueCat (${res.status})`,
      }
    }

    const payload = await res.json().catch(() => null)
    const subscriber = payload?.subscriber
    if (!subscriber) {
      return { verified: false, reason: 'Invalid subscriber response from RevenueCat' }
    }

    const normalizedCandidates = candidateProductIds
      .map((id) => id.toLowerCase().trim())
      .filter(Boolean)

    const nowMs = Date.now()

    if (options.allowSubscription !== false && subscriber.subscriptions) {
      for (const [productId, subData] of Object.entries<any>(subscriber.subscriptions)) {
        const expMs = subData?.expires_date ? Date.parse(subData.expires_date) : null
        const isActive = expMs === null || Number.isNaN(expMs) || expMs > nowMs
        if (!isActive) continue

        if (
          normalizedCandidates.length === 0 ||
          normalizedCandidates.includes(productId.toLowerCase())
        ) {
          return { verified: true, matchedProductId: productId }
        }
      }
    }

    if (options.allowNonSubscription !== false && subscriber.non_subscriptions) {
      for (const [productId, txList] of Object.entries<any>(subscriber.non_subscriptions)) {
        if (!Array.isArray(txList) || txList.length === 0) continue
        if (
          normalizedCandidates.length === 0 ||
          normalizedCandidates.includes(productId.toLowerCase())
        ) {
          return { verified: true, matchedProductId: productId }
        }
      }
    }

    return {
      verified: false,
      reason: 'No matching active Apple purchase found for this account.',
    }
  } catch (err: any) {
    console.error('[RevenueCat] Verification network error:', err)
    return {
      verified: false,
      reason: 'Could not reach Apple purchase verification service.',
    }
  }
}
