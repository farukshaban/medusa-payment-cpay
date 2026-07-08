# Changelog

## 1.2.0 — 2026-07-08

> These notes describe behavior currently shipped in the **deployed integration**
> (carbox-backend `src/api/webhooks/cpay` + carbox-storefront). The standalone
> package's `webhook.ts` has not yet been ported — bring it in sync when copying
> these files back into the package.

### Added
- **Backend-side order placement (full decouple).** The webhook now runs
  `completeCartWorkflow` the moment it authorizes the payment, so order creation
  no longer depends on the customer's browser returning to the callback page —
  closing the "money taken, no order" gap on the happy path. Idempotent per cart
  (returns the existing order for an already-completed cart; skips when
  `cart.completed_at` is set) → no double order. Capture stays a local state
  transition → no double charge. Best-effort: a completion failure is
  dead-lettered but still returns the success redirect (money already captured).
- **cPay response tracking on the order.** `cpay_details2` (our ref),
  `cpay_payment_ref` (bank ref), `cpay_amount`, and `cpay_authorized_at` are
  stamped on `order.metadata` for support / refunds / reconciliation. The full
  raw response stays on `payment_session.data.cpay_response`; the `ReturnCheckSum`
  is deliberately kept off client-readable `order.metadata` to prevent an offline
  checksum-key recovery attempt.
- **`GET /store/cpay/order-by-ref/:ref`** (storefront backend) resolves a Details2
  reference to an existing order (`{ order_id, country_code }`), letting the
  callback redirect a cookieless duplicate/late invocation to the confirmation
  page.

### Changed
- Webhook browser-return HTML now performs a **single** navigation
  (`window.location.replace`, with the meta-refresh confined to `<noscript>`),
  replacing the previous meta-refresh + `location.href` combo that could load the
  callback twice and run `placeOrder` a second time.
- Storefront `placeOrder` accepts a cPay ref and recovers the existing order
  instead of throwing when the cart cookie is gone.

### Fixed
- False "No existing cart found when placing an order" alerts caused by a
  duplicate `placeOrder` running after the first success had already cleared the
  cart cookie (the order existed; nothing was lost). Addressed at the root: the
  browser dependency (decouple, above), the duplicate navigation (single
  redirect), and the storefront cart cookie is now `sameSite: lax` + `path: /`
  (was `strict`) so it survives the cross-site return from the gateway.

## 1.1.0 — 2026-04-24

### Security
- ReturnCheckSum validation now rejects unexpected parameter names (attacker-controlled fields coerced to `""` previously passed validation).
- ReturnCheckSum validation now requires the 8 security-critical fields (`AmountToPay`, `AmountCurrency`, `PayToMerchant`, `MerchantName`, `Details1`, `Details2`, `PaymentOKURL`, `PaymentFailURL`) to be declared in the header.
- Webhook rejects callbacks where `status=ok` but required identifiers (`resource_id`, `Details2`, `cPayPaymentRef`) are missing — prevents "money taken, no order" states.
- `expected_amount` on payment sessions is now mandatory (was optional). Sessions without it are refused — prevents amount-tampering if the checksum key leaks.
- `cPayPaymentRef` replay protection: duplicate PUSHes for the same payment reference are idempotent no-ops instead of double-authorizing.
- Webhook `updatePaymentSession` failures now return a fail redirect instead of lying with success.
- Removed GET handler from the webhook route — cPay should be configured POST-only to avoid checksum and payment params leaking into proxy/CDN access logs.

### Added
- `src/subscribers/cpay-auto-capture.ts` subscriber that auto-captures cPay payments on `order.placed`. cPay's default transaction type is a one-step purchase where money is taken immediately at the gateway, but Medusa v2's cart completion only marks payments as `authorized`, leaving every successful order stuck in authorized state. This subscriber closes that gap.

### Changed
- Webhook session-not-found branch upgraded from warning to fail redirect.

## 1.0.2 — 2026-03-09
- Previous release.
