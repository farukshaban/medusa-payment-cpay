"use client"

/**
 * Reference implementation: cPay Callback Page for MedusaJS v2 storefront.
 *
 * Place this at a route like: /payment/cpay/callback
 *
 * The Medusa backend webhook redirects the browser here after
 * processing the cPay payment response.
 *
 * Query params received:
 *   cpay_status: "success" | "fail"
 *   ref: Details2 reference
 *   order_id: the Medusa order that the webhook placed (success only)
 *   error: optional error message
 *
 * On success with order_id: the order exists already — go to its
 * confirmation page. Do NOT complete the cart again.
 * On success without order_id (the webhook could not place the order):
 * complete the cart from the storefront as a fallback.
 * On failure: shows error with retry option.
 */

import { useEffect, useRef, useState } from "react"

type CPayCallbackProps = {
  status: string
  reference?: string
  errorMessage?: string
  /** order_id query param */
  orderId?: string
  /** Go to the confirmation page of an order that exists (and clear the cart cookie) */
  onOrderPlaced: (orderId: string) => void
  /** Fallback: your cart completion function (e.g., placeOrder from Medusa SDK) */
  onCompleteCart: () => Promise<void>
  /** Called when customer wants to retry payment */
  onRetry: () => void
  /** Called when customer wants to go back to cart */
  onBackToCart: () => void
}

export const CPayCallback: React.FC<CPayCallbackProps> = ({
  status,
  reference,
  errorMessage,
  orderId,
  onOrderPlaced,
  onCompleteCart,
  onRetry,
  onBackToCart,
}) => {
  const [state, setState] = useState<"processing" | "error">(
    status === "success" ? "processing" : "error"
  )
  const [error, setError] = useState(errorMessage || "")
  const attempted = useRef(false)

  useEffect(() => {
    if (status !== "success" || attempted.current) return
    attempted.current = true

    if (orderId) {
      onOrderPlaced(orderId)
      return
    }
    onCompleteCart().catch((err) => {
      setState("error")
      setError(err?.message || "Failed to complete order. Please contact support.")
    })
  }, [status, orderId, onOrderPlaced, onCompleteCart])

  if (state === "processing") {
    return (
      <div>
        <p>Processing your payment...</p>
        <p>Please wait while we complete your order.</p>
      </div>
    )
  }

  return (
    <div>
      <h2>Payment failed</h2>
      <p>{error || "Your payment could not be processed. Please try again."}</p>
      {reference && <p>Reference: {reference}</p>}
      <button onClick={onBackToCart}>Back to cart</button>
      <button onClick={onRetry}>Try again</button>
    </div>
  )
}
