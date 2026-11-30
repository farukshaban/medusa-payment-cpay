import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import {
  ContainerRegistrationKeys,
  Modules,
} from "@medusajs/framework/utils"
import { capturePaymentWorkflow } from "@medusajs/medusa/core-flows"

/**
 * Auto-capture cPay payments when the order is placed.
 *
 * cPay's default transaction type is a one-step **purchase** (spec
 * v3.5 p.4): the customer's card is charged immediately on the cPay
 * gateway, not reserved. Medusa v2's default `cart.complete()` flow,
 * however, only **authorises** the payment and leaves it marked as
 * such until an admin (or automation) explicitly captures.
 *
 * That gap meant every successful cPay order sat with
 * `payment_status = authorized` in Medusa even though the money had
 * already been collected — confusing for staff and wrong for financial
 * reconciliation.
 *
 * This subscriber fires on `order.placed`, finds any cPay payment
 * attached to the order, and invokes `capturePaymentWorkflow` to mark
 * it captured. No external API call is made — our cPay provider's
 * `capturePayment` is a local state transition (the money was already
 * taken at the gateway).
 *
 * Cash-on-delivery (manual / `pp_system_default`) and other providers
 * are skipped; only `pp_cpay_*` is auto-captured.
 */
export default async function autoCaptureCpayOnOrderPlaced({
  event,
  container,
}: SubscriberArgs<{ id: string }>) {
  const logger = container.resolve("logger")
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const orderId = event.data.id

  try {
    const { data: orders } = await query.graph({
      entity: "order",
      fields: [
        "id",
        "payment_collections.id",
        "payment_collections.payments.id",
        "payment_collections.payments.provider_id",
        "payment_collections.payments.captured_at",
      ],
      filters: { id: orderId },
    })

    const order = orders?.[0]
    if (!order?.payment_collections?.length) return

    for (const pc of order.payment_collections) {
      if (!pc) continue
      for (const payment of pc.payments ?? []) {
        if (!payment) continue
        const providerId = payment.provider_id as string | undefined
        if (!providerId?.startsWith("pp_cpay")) continue
        if (payment.captured_at) continue // already captured

        await capturePaymentWorkflow(container).run({
          input: { payment_id: payment.id },
        })

        logger.info(
          `[cpay-auto-capture] captured payment ${payment.id} on order ${order.id}`
        )
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logger.warn(
      `[cpay-auto-capture] failed for order ${orderId}: ${message}`
    )
  }
}

export const config: SubscriberConfig = {
  event: "order.placed",
}
