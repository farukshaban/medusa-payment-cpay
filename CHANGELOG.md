# Changelog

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
