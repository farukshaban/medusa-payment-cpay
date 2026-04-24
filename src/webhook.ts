import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import { validateReturnChecksum } from "./checksum"

/**
 * cPay Webhook / Callback Route
 *
 * This endpoint receives both:
 * 1. PUSH notifications (server-to-server POST from cPay)
 * 2. Browser redirects (POST from customer's browser after payment)
 *
 * cPay sends to the same PaymentOKURL/PaymentFailURL for both channels.
 *
 * Flow:
 * - Validate ReturnCheckSum to prove response authenticity
 * - Find and authorize the payment session
 * - Return 200 with HTML redirect (200 satisfies cPay PUSH, HTML redirects browser)
 *
 * PUSH notification retry schedule (if non-200 response):
 * T1: first push → T2: browser redirect → T3: T1+15s → T4: T3+5min → T5: T4+1h
 */
export async function POST(req: MedusaRequest, res: MedusaResponse) {
  try {
    // Parse cPay parameters from POST body
    // Body may be application/x-www-form-urlencoded or JSON
    const params = parseParams(req)

    const returnChecksumHeader = params.ReturnCheckSumHeader
    const returnChecksum = params.ReturnCheckSum
    const status = (req.query?.status as string) ?? "ok"
    const ref = (req.query?.ref as string) ?? params.Details2
    const resourceId = req.query?.resource_id as string

    // If no checksum data, this isn't a valid cPay callback
    if (!returnChecksumHeader || !returnChecksum) {
      console.error("[cPay webhook] Missing ReturnCheckSum headers")
      return respondWithRedirect(res, getStorefrontUrl(req), "fail", ref, "Missing checksum data")
    }

    // Get the checksum key from environment
    const checksumKey = process.env.CPAY_CHECKSUM_KEY
    if (!checksumKey) {
      console.error("[cPay webhook] CPAY_CHECKSUM_KEY not configured")
      return respondWithRedirect(res, getStorefrontUrl(req), "fail", ref, "Server configuration error")
    }

    // Validate the ReturnCheckSum
    const validation = validateReturnChecksum(
      params,
      returnChecksumHeader,
      returnChecksum,
      checksumKey
    )

    if (!validation.valid) {
      console.error("[cPay webhook] CheckSum validation failed:", validation.error)
      return respondWithRedirect(res, getStorefrontUrl(req), "fail", ref, "Invalid checksum")
    }

    // Validate amount matches (prevent amount tampering)
    const amountToPay = params.AmountToPay
    const details2 = params.Details2
    const cPayPaymentRef = params.cPayPaymentRef

    console.log(`[cPay webhook] Valid payment callback: Details2=${details2}, Amount=${amountToPay}, cPayRef=${cPayPaymentRef}, Status=${status}`)

    // Identifier guard: when status is "ok" but required identifiers are
    // missing, we cannot authorize the session. Previously this silently
    // fell through to a "success" redirect → customer charged at cPay, no
    // order created on our side.
    if (status === "ok" && (!resourceId || !details2 || !cPayPaymentRef)) {
      console.error(
        `[cPay webhook] Status=ok but missing identifiers: resourceId=${resourceId}, details2=${details2}, cPayPaymentRef=${cPayPaymentRef}`
      )
      return respondWithRedirect(
        res,
        getStorefrontUrl(req),
        "fail",
        ref,
        `Payment verification failed — please contact support with reference ${ref}`
      )
    }

    // Find and update the payment session
    if (status === "ok" && resourceId) {
      try {
        const paymentModule = req.scope.resolve(Modules.PAYMENT) as any

        // Find payment sessions for this payment collection
        const sessions = await paymentModule.listPaymentSessions(
          {
            payment_collection_id: resourceId,
            provider_id: "pp_cpay_cpay",
          },
          { select: ["id", "data"] }
        )

        // Find session matching our Details2 reference
        const session = sessions.find(
          (s: any) => s.data?.details2 === details2
        )

        if (session) {
          // HARDENED amount guard: `expected_amount` MUST be present on
          // the session, and it MUST match the cPay-reported AmountToPay.
          // Missing `expected_amount` = session was created by a path
          // that didn't stamp it → we can't verify, so refuse to trust.
          // (Previously: missing `expected_amount` silently allowed any
          // AmountToPay through — an attacker who learned the checksum
          // key could authorise a 1-unit charge for a large cart.)
          if (!session.data?.expected_amount) {
            console.error(
              `[cPay webhook] Session ${session.id} has no expected_amount — refusing to authorise`
            )
            return respondWithRedirect(
              res,
              getStorefrontUrl(req),
              "fail",
              ref,
              "Session not authorised"
            )
          }
          if (session.data.expected_amount !== amountToPay) {
            console.error(
              `[cPay webhook] Amount mismatch: expected ${session.data.expected_amount}, got ${amountToPay}`
            )
            return respondWithRedirect(
              res,
              getStorefrontUrl(req),
              "fail",
              ref,
              "Amount mismatch"
            )
          }

          // Replay protection: if this cPayPaymentRef has been processed
          // on this session already, short-circuit. cPay may send PUSH
          // retries (T1, T3, T5, T7 per spec) if our earlier response
          // didn't 200 cleanly — we need to be idempotent for those,
          // and this also makes a forged replay with the same ref a
          // no-op rather than a double-authorise.
          const existingRef = session.data?.cpay_payment_ref as
            | string
            | undefined
          if (existingRef && cPayPaymentRef && existingRef === cPayPaymentRef) {
            console.log(
              `[cPay webhook] Duplicate PUSH for ref=${cPayPaymentRef} on session ${session.id} — idempotent no-op`
            )
            return respondWithRedirect(
              res,
              getStorefrontUrl(req),
              "success",
              ref
            )
          }

          // Update session data to mark as authorized
          try {
            await paymentModule.updatePaymentSession({
              id: session.id,
              data: {
                ...session.data,
                cpay_authorized: true,
                cpay_payment_ref: cPayPaymentRef || undefined,
                cpay_response: params,
                authorized_at: new Date().toISOString(),
                status: "authorized",
              },
            })
          } catch (updateErr) {
            // The session update failed. Previously we logged + still
            // returned success, which lied to the customer (the order
            // would then throw `__CPAY_NOT_AUTHORIZED__` at complete
            // time). Be honest — redirect to fail so the callback page
            // shows a retry option, and return 200 to cPay so it
            // doesn't flood retries.
            console.error(
              `[cPay webhook] updatePaymentSession failed for ${session.id}:`,
              updateErr
            )
            return respondWithRedirect(
              res,
              getStorefrontUrl(req),
              "fail",
              ref,
              "Could not finalise payment session"
            )
          }

          console.log(`[cPay webhook] Session ${session.id} authorized successfully`)
        } else {
          // No matching session means we cannot record the authorization
          // anywhere. Previously we fell through to "success" and cPay
          // kept the money with no order on our side.
          console.error(
            `[cPay webhook] No session found for Details2=${details2} in collection ${resourceId}`
          )
          return respondWithRedirect(
            res,
            getStorefrontUrl(req),
            "fail",
            ref,
            `Payment session not found — please contact support with reference ${ref}`
          )
        }
      } catch (err) {
        // Inner-catch hardening: listPaymentSessions / amount-check errors
        // previously fell through to a success redirect. That lies to the
        // customer. Fail honestly while still returning 200 to cPay.
        console.error("[cPay webhook] Error updating payment session:", err)
        return respondWithRedirect(
          res,
          getStorefrontUrl(req),
          "fail",
          ref,
          `Payment verification failed — please contact support with reference ${ref}`
        )
      }
    }

    // Respond: 200 satisfies PUSH, HTML body redirects browser
    const redirectStatus = status === "ok" ? "success" : "fail"
    return respondWithRedirect(res, getStorefrontUrl(req), redirectStatus, ref)
  } catch (err) {
    console.error("[cPay webhook] Unhandled error:", err)
    // Outer-catch hardening: previously returned plain "OK" which left the
    // customer's browser stuck on cPay with no redirect. Always send the
    // HTML redirect so the callback page can show retry/contact options.
    // Guard against getStorefrontUrl() throwing so we never fail to
    // return 200 to cPay (which would trigger PUSH retries).
    try {
      return respondWithRedirect(
        res,
        getStorefrontUrl(req),
        "fail",
        undefined,
        "An internal error occurred"
      )
    } catch (redirectErr) {
      console.error(
        "[cPay webhook] Could not build redirect in outer catch:",
        redirectErr
      )
      // Last-resort fallback so cPay still gets its required 200.
      return res.status(200).send("OK")
    }
  }
}

// GET removed — cPay should be configured to use POST for both PUSH and
// browser redirects. If a GET arrives it's either misconfiguration or an
// attacker probing; let the framework 404 it. Rationale: GET would leak
// the ReturnCheckSum params (including the MD5) into access logs, browser
// history, and proxy/CDN logs.

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function getStorefrontUrl(req: MedusaRequest): string {
  const url = process.env.CPAY_STOREFRONT_URL || process.env.STORE_CORS?.split(",")[0]
  if (!url) {
    throw new Error("CPAY_STOREFRONT_URL or STORE_CORS env var is required")
  }
  return url
}

/**
 * Return HTTP 200 with an HTML page that redirects the browser.
 *
 * Why 200 + HTML instead of 302:
 * - cPay PUSH notifications require HTTP 200 (otherwise retries)
 * - Browser will follow the meta-refresh/JS redirect
 * - This single response satisfies both channels
 */
function respondWithRedirect(
  res: MedusaResponse,
  storefrontUrl: string,
  status: "success" | "fail",
  ref?: string,
  error?: string
) {
  const params = new URLSearchParams()
  params.set("cpay_status", status)
  if (ref) params.set("ref", ref)
  if (error) params.set("error", error)

  const redirectUrl = `${storefrontUrl}/payment/cpay/callback?${params}`

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="refresh" content="0;url=${escapeHtml(redirectUrl)}">
  <title>Redirecting...</title>
</head>
<body>
  <p>Redirecting to your order...</p>
  <script>window.location.href=${JSON.stringify(redirectUrl)};</script>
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
