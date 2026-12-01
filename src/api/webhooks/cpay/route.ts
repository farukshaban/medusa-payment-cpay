import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { completeCartWorkflow } from "@medusajs/medusa/core-flows"
import {
  parseChecksumAlgorithm,
  parseChecksumHeader,
  validateReturnChecksum,
} from "../../../lib/checksum"

/**
 * cPay Webhook / Callback Route — POST /webhooks/cpay
 *
 * This endpoint receives both:
 * 1. PUSH notifications (server-to-server POST from cPay)
 * 2. Browser redirects (POST from customer's browser after payment)
 *
 * cPay sends both to PaymentOKURL (success) or PaymentFailURL (failure).
 * The body has NO outcome field: the only difference is the `status` query
 * parameter that the provider put in the two URLs.
 *
 * Flow:
 * - Validate ReturnCheckSum to prove response authenticity
 * - ok: authorize the payment session and place the order
 * - fail: record the failure on the payment session
 * - Return 200 with HTML redirect (200 satisfies cPay PUSH, HTML redirects browser)
 *
 * Configuration (environment): CPAY_CHECKSUM_KEY, CPAY_STOREFRONT_URL
 * (fallback: first entry of STORE_CORS), CPAY_CHECKSUM_ALGORITHM (md5 | sha256).
 *
 * GET is not handled on purpose: it would put the checksum parameters into
 * access logs, browser history and proxy logs.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const logger = req.scope.resolve("logger")
  try {
    const params = parseParams(req)
    const details2 = params.Details2
    const amountToPay = params.AmountToPay
    const ref = details2 ?? (req.query?.ref as string | undefined)
    const status = req.query?.status as string | undefined

    const fail = (error: string) => respondWithRedirect(res, "fail", { ref, error })

    if (!params.ReturnCheckSumHeader || !params.ReturnCheckSum) {
      logger.error("[cPay webhook] Missing ReturnCheckSum parameters")
      return fail("Missing checksum data")
    }

    const checksumKey = process.env.CPAY_CHECKSUM_KEY
    if (!checksumKey) {
      logger.error("[cPay webhook] CPAY_CHECKSUM_KEY not configured")
      return fail("Server configuration error")
    }

    const validation = validateReturnChecksum(
      params,
      params.ReturnCheckSumHeader,
      params.ReturnCheckSum,
      checksumKey,
      parseChecksumAlgorithm(process.env.CPAY_CHECKSUM_ALGORITHM)
    )
    if (!validation.valid) {
      logger.error(`[cPay webhook] CheckSum validation failed: ${validation.error}`)
      return fail("Invalid checksum")
    }

    // Use the payment reference only when cPay signed it. When the customer
    // cancels on the first cPay screen, cPayPaymentRef is not in the
    // ReturnCheckSum, and the checksum does not cover body fields that its
    // header does not name. A reference that someone added to such a body
    // must not count as a payment.
    const cPayPaymentRef = parseChecksumHeader(
      params.ReturnCheckSumHeader
    ).paramNames.includes("cPayPaymentRef")
      ? params.cPayPaymentRef
      : undefined

    // One grep-able line when a customer may have been charged but we cannot
    // continue. An admin can reconcile with Details2 + cPayRef + AmountToPay.
    const deadLetter = (reason: string) =>
      logger.error(
        `[cpay-deadletter] reason=${reason} status=${status} ref=${details2 ?? "(none)"} cPayRef=${cPayPaymentRef ?? "(none)"} amount=${amountToPay ?? "(none)"}`
      )

    // The outcome is known only from `status`. Without a valid value we must
    // not guess: a guess of "ok" authorizes a declined payment, and a guess of
    // "fail" blocks a paid one.
    if (status !== "ok" && status !== "fail") {
      deadLetter("unknown-status")
      return fail(`Payment verification failed — please contact support with reference ${ref}`)
    }

    const paymentModule = req.scope.resolve(Modules.PAYMENT) as any

    if (status === "fail") {
      // Best-effort bookkeeping: it must never change what the customer sees.
      try {
        await recordFailure(paymentModule, params, cPayPaymentRef, deadLetter)
      } catch (err) {
        logger.warn(`[cPay webhook] Could not record failure for ${details2}: ${err}`)
      }
      return respondWithRedirect(res, "fail", { ref })
    }

    // ----- status === "ok" -----

    // cPay generates cPayPaymentRef only when card data was submitted, so a
    // success callback without it is not a payment.
    if (!details2 || !cPayPaymentRef) {
      deadLetter("missing-cpay-fields")
      return fail("Payment verification failed — missing cPay fields")
    }

    let session: any
    try {
      session = await findSession(paymentModule, params)
    } catch (err) {
      deadLetter(`lookup-threw err=${err}`)
      return fail(`Payment verification failed — please contact support with reference ${ref}`)
    }
    if (!session) {
      deadLetter("no-session")
      return fail(`Payment session not found — please contact support with reference ${ref}`)
    }

    // The amount that the session was created with must be present, and it
    // must be the amount that cPay charged.
    if (!session.data?.expected_amount) {
      deadLetter(`session=${session.id} missing-expected-amount`)
      return fail("Payment verification failed — session has no expected amount")
    }
    if (session.data.expected_amount !== amountToPay) {
      deadLetter(
        `session=${session.id} amount-mismatch expected=${session.data.expected_amount}`
      )
      return fail("Payment verification failed — amount mismatch")
    }

    // A payment reference that cPay already reported on PaymentFailURL can
    // never authorize. The body has no outcome field, so a signed failure
    // body that is posted to the ok URL is otherwise a valid success. cPay
    // sends the PUSH to PaymentFailURL before it redirects the browser, so
    // the failure is recorded before the customer has that body.
    if (failedRefsOf(session).includes(cPayPaymentRef)) {
      deadLetter(`session=${session.id} ok-after-fail-same-ref`)
      return fail("Payment was declined")
    }

    // cPay repeats the PUSH (T1, +15 s, +5 min, +1 h) and the browser posts
    // the same body. A repeated reference does not authorize again.
    if (session.data.cpay_payment_ref !== cPayPaymentRef) {
      try {
        // amount, currency_code and provider_id are required by the Payment
        // Module on update, also when only `data` changes.
        await paymentModule.updatePaymentSession({
          id: session.id,
          amount: session.amount,
          currency_code: session.currency_code,
          provider_id: session.provider_id,
          data: {
            ...session.data,
            cpay_authorized: true,
            cpay_failed: false,
            cpay_payment_ref: cPayPaymentRef,
            cpay_response: params,
            authorized_at: new Date().toISOString(),
            status: "authorized",
          },
        })
      } catch (err) {
        deadLetter(`session=${session.id} update-threw err=${err}`)
        return fail(`Could not save the payment — please contact support with reference ${ref}`)
      }
      logger.info(`[cPay webhook] Session ${session.id} authorized (Details2=${details2})`)
    }

    // Place the order here, so it does not depend on the customer's browser
    // returning to the storefront. Best-effort: the money is already taken,
    // so a failure is dead-lettered and the customer still gets the success
    // redirect. The storefront callback and the next PUSH try again.
    let orderId: string | undefined
    try {
      orderId = await placeOrder(req.scope, logger, session.payment_collection_id, {
        details2,
        cPayPaymentRef,
        amountToPay,
      })
    } catch (err) {
      deadLetter(`session=${session.id} complete-order-threw err=${err}`)
    }

    return respondWithRedirect(res, "success", { ref, orderId })
  } catch (err) {
    logger.error(`[cPay webhook] Unhandled error: ${err}`)
    // Always answer 200 (a different status makes cPay repeat the PUSH), and
    // always try to send the browser back to the storefront.
    try {
      return respondWithRedirect(res, "fail", { error: "An internal error occurred" })
    } catch {
      return res.status(200).send("OK")
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SESSION_FIELDS = [
  "id",
  "amount",
  "currency_code",
  "provider_id",
  "data",
  "payment_collection_id",
]

function parseParams(req: MedusaRequest): Record<string, string> {
  const body = req.body as Record<string, unknown> | undefined
  if (!body || typeof body !== "object") return {}

  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(body)) {
    if (value != null) {
      result[key] = String(value)
    }
  }
  return result
}

/**
 * Find the payment session of a checksum-validated callback.
 *
 * The session ID is read from PaymentOKURL in the BODY (signed by cPay), never
 * from the request query, which anyone can change.
 */
async function findSession(paymentModule: any, params: Record<string, string>) {
  const details2 = params.Details2
  if (!details2) return undefined

  let sid: string | null = null
  try {
    sid = new URL(params.PaymentOKURL).searchParams.get("sid")
  } catch {
    // not a URL — use the fallback
  }
  if (sid) {
    const [session] = await paymentModule.listPaymentSessions(
      { id: sid },
      { select: SESSION_FIELDS }
    )
    if (session?.data?.details2 === details2) return session
  }

  // Fallback for sessions that 1.x created (no `sid` in the URL).
  // shortcut: scans the 1000 newest sessions; remove when no 1.x session can be open.
  const sessions = await paymentModule.listPaymentSessions(
    {},
    { select: SESSION_FIELDS, order: { created_at: "DESC" }, take: 1000 }
  )
  return sessions.find(
    (s: any) => s.provider_id?.startsWith("pp_cpay") && s.data?.details2 === details2
  )
}

function failedRefsOf(session: any): string[] {
  const refs = session?.data?.cpay_failed_refs
  return Array.isArray(refs) ? refs : []
}

/**
 * Record on the session that cPay reported a failure. This tells a declined
 * card apart from a payment that had no callback at all, and it lets the ok
 * path refuse the same payment reference later.
 */
async function recordFailure(
  paymentModule: any,
  params: Record<string, string>,
  cPayPaymentRef: string | undefined,
  deadLetter: (reason: string) => void
) {
  const session = await findSession(paymentModule, params)
  if (!session) return

  if (session.data?.cpay_authorized) {
    // A fail callback must never overwrite an authorized payment.
    deadLetter(`session=${session.id} fail-after-authorized`)
    return
  }
  // A session can have more than one failed attempt. Each reference is kept,
  // so that none of them can authorize later.
  const failedRefs = failedRefsOf(session)
  const isNewFailedRef = !!cPayPaymentRef && !failedRefs.includes(cPayPaymentRef)
  if (session.data?.cpay_failed && !isNewFailedRef) return // repeated PUSH

  await paymentModule.updatePaymentSession({
    id: session.id,
    amount: session.amount,
    currency_code: session.currency_code,
    provider_id: session.provider_id,
    data: {
      ...session.data,
      cpay_failed: true,
      cpay_fail_response: params,
      cpay_payment_ref_on_fail: cPayPaymentRef || null,
      cpay_failed_refs: isNewFailedRef ? [...failedRefs, cPayPaymentRef] : failedRefs,
      failed_at: new Date().toISOString(),
      status: "failed",
    },
  })
}

/**
 * Place the order for an authorized cPay session and return its ID.
 * Idempotent: a cart that is already completed is not completed again.
 */
async function placeOrder(
  container: MedusaRequest["scope"],
  logger: { info: (m: string) => void; warn: (m: string) => void },
  paymentCollectionId: string | undefined,
  tracking: { details2: string; cPayPaymentRef: string; amountToPay: string }
): Promise<string | undefined> {
  if (!paymentCollectionId) return undefined
  const query = container.resolve(ContainerRegistrationKeys.QUERY)

  const { data: collections } = await query.graph({
    entity: "payment_collection",
    fields: ["id", "cart.id", "cart.completed_at"],
    filters: { id: paymentCollectionId },
  })
  const cart = (collections as any[])?.[0]?.cart
  if (!cart?.id) {
    logger.warn(`[cPay webhook] No cart for payment_collection ${paymentCollectionId}`)
    return undefined
  }

  let orderId: string | undefined
  if (cart.completed_at) {
    const { data: orderCarts } = await query.graph({
      entity: "order_cart",
      fields: ["order_id"],
      filters: { cart_id: cart.id },
    })
    orderId = (orderCarts as any[])?.[0]?.order_id
  } else {
    const { result } = await completeCartWorkflow(container).run({
      input: { id: cart.id },
    })
    orderId = (result as any)?.id
    logger.info(`[cPay webhook] Placed order ${orderId} from cart ${cart.id}`)
  }

  if (orderId) {
    await stampTracking(container, logger, orderId, tracking)
  }
  return orderId
}

/**
 * Put the cPay references on order.metadata for support and reconciliation.
 * The customer can read order.metadata through the Store API, so the full
 * response (with the ReturnCheckSum) stays on the payment session only.
 */
async function stampTracking(
  container: MedusaRequest["scope"],
  logger: { warn: (m: string) => void },
  orderId: string,
  tracking: { details2: string; cPayPaymentRef: string; amountToPay: string }
) {
  try {
    const query = container.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({
      entity: "order",
      fields: ["id", "metadata"],
      filters: { id: orderId },
    })
    const existing = ((data as any[])?.[0]?.metadata ?? {}) as Record<string, unknown>
    if (existing.cpay_payment_ref) return // already stamped

    const orderModule = container.resolve(Modules.ORDER) as any
    await orderModule.updateOrders([
      {
        id: orderId,
        metadata: {
          ...existing,
          cpay_details2: tracking.details2,
          cpay_payment_ref: tracking.cPayPaymentRef,
          cpay_amount: tracking.amountToPay,
          cpay_authorized_at: new Date().toISOString(),
        },
      },
    ])
  } catch (err) {
    logger.warn(`[cPay webhook] Could not stamp cPay data on order ${orderId}: ${err}`)
  }
}

/**
 * Return HTTP 200 with an HTML page that redirects the browser.
 *
 * Why 200 + HTML and not 302: a cPay PUSH requires HTTP 200 (otherwise cPay
 * repeats it), and the browser follows the page. One response serves both.
 */
function respondWithRedirect(
  res: MedusaResponse,
  status: "success" | "fail",
  extra: { ref?: string; error?: string; orderId?: string } = {}
) {
  const storefrontUrl =
    process.env.CPAY_STOREFRONT_URL || process.env.STORE_CORS?.split(",")[0]
  if (!storefrontUrl) {
    throw new Error("CPAY_STOREFRONT_URL or STORE_CORS env var is required")
  }

  const params = new URLSearchParams({ cpay_status: status })
  if (extra.ref) params.set("ref", extra.ref)
  if (extra.orderId) params.set("order_id", extra.orderId)
  if (extra.error) params.set("error", extra.error)

  const redirectUrl = `${storefrontUrl}/payment/cpay/callback?${params}`

  // One navigation only: `location.replace` for JS browsers, and the
  // meta refresh inside <noscript>. Two navigations load the callback page
  // two times. "<" is escaped so the URL cannot close the script element.
  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <noscript><meta http-equiv="refresh" content="0;url=${escapeHtml(redirectUrl)}"></noscript>
  <title>Redirecting...</title>
</head>
<body>
  <p>Redirecting to your order...</p>
  <script>window.location.replace(${JSON.stringify(redirectUrl).replace(/</g, "\\u003c")});</script>
</body>
</html>`

  res.status(200).setHeader("Content-Type", "text/html; charset=utf-8").send(html)
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}
