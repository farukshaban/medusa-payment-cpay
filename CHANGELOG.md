# Changelog

## 2.0.1 — 2026-12-02

### Security
- `cPayPaymentRef` is used only when it is in the ReturnCheckSum. A reference that was added to a signed callback without one (a payment that the customer cancelled on the first cPay screen) is ignored.
- Every failed payment reference of a session is kept (`cpay_failed_refs`), not only the first. A success callback for any of them is refused.

## 2.0.0 — 2026-11-30

**Breaking release.** The package is now a Medusa plugin. See "Upgrade from 1.x" in the README.

### Changed (breaking)
- **Medusa plugin.** The webhook route (`POST /webhooks/cpay`) and the auto-capture subscriber load automatically. No files to copy, no body-parser middleware. Register the plugin under `plugins` and the provider as `medusa-payment-cpay/providers/cpay`.
- Requires Medusa `>= 2.13.0` (was `>= 2.0.0`, which was never verified).
- No root export. Checksum utilities are at `medusa-payment-cpay/lib/checksum`.
- `generateChecksum` no longer returns `inputString` (it contained the checksum key).
- `storefrontUrl` is no longer a required provider option. The webhook reads `CPAY_STOREFRONT_URL`.
- `Country` is sent as ISO 3166-1 numeric, `Telephone` as digits only; `Address` and `City` are limited to 50 characters. Values that do not fit a numeric cPay field are omitted.
- The provider's `getWebhookActionAndData` returns `not_supported`. Only `/webhooks/cpay` handles cPay callbacks.

### Added
- **Backend-side order placement.** The webhook completes the cart when it authorizes the payment, so the order does not depend on the customer's browser. Idempotent per cart. The storefront callback receives `order_id`.
- **cPay references on the order:** `cpay_details2`, `cpay_payment_ref`, `cpay_amount`, `cpay_authorized_at` in `order.metadata`. The full response stays on the payment session.
- **Failed payments are recorded** on the payment session (`cpay_failed`, `cpay_payment_ref_on_fail`, `failed_at`).
- **SHA256 checksum** (specification v3.5, HMAC-SHA256) with `checksumAlgorithm: "sha256"` / `CPAY_CHECKSUM_ALGORITHM`. Matches the specification example; not yet run against the cPay system. MD5 stays the default.
- `isSimple` option (specification v3.x).
- `[cpay-deadletter]` log lines for payments that need manual reconciliation.
- Tests for the provider and the webhook; CI.

### Fixed
- The webhook no longer needs `resource_id` in the callback URL (Medusa does not supply it, so every successful payment was refused). The session is found from the signed response.
- `updatePaymentSession` is called with `amount`, `currency_code` and `provider_id` (the Payment Module rejects an update without them).
- The redirect page navigates one time (`location.replace`, meta refresh only in `<noscript>`). Two navigations could run the callback page two times.
- Amounts are validated and rounded. A fractional amount produced an invalid `AmountToPay` (for example `19.99` gave `1998.9999999999998`).
- The provider ID is no longer hard-coded to `pp_cpay_cpay` in the webhook.
- ReturnCheckSum validation accepts new parameters that cPay adds (the specification allows this) when they are signed and present in the body. The 1.1.0 allowlist would have refused every payment after such a change.

### Security
- Stricter consistency checks on callbacks: a callback without a valid `status` does nothing, and success and failure callbacks for the same payment reference cannot contradict each other.
- Payment session data is fully set by the provider when a session is created.
- Validation errors no longer contain the computed checksum.
- `Details2` is generated with a cryptographic random source.
- Checksum comparison is constant-time.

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
