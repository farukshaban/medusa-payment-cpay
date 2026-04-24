# medusa-payment-cpay

cPay payment provider for [MedusaJS v2](https://medusajs.com). Integrates the [cPay](https://www.cpay.com.mk) card payment gateway used in North Macedonia.

Built according to **cPay Merchant Integration Specification v2.6.8**.

Supported cards: MasterCard, Maestro, Visa, Diners Club, Domestic cards.

## How It Works

cPay is a **redirect-based** payment gateway. Card details are never entered on your site:

```
  Customer         Storefront         Medusa Backend           cPay
     |                 |                    |                     |
     |-- select cPay ->|                    |                     |
     |                 |-- initiatePayment->|                     |
     |                 |<-- form params ----|                     |
     |<-- redirect ----|----------- POST hidden form ----------->|
     |                 |                    |                     |
     |                 |          (customer enters card on cPay)  |
     |                 |                    |                     |
     |                 |                    |<--- PUSH (T1) ------|
     |                 |                    |---- 200 OK -------->|
     |<--------------------------- browser redirect --------------|
     |                 |                    |                     |
     |--- callback --->|--- placeOrder ---->|                     |
     |                 |<-- order created --|                     |
     |<-- confirmation-|                    |                     |
```

## Installation

### Option A: Install via npm / yarn

```bash
# npm
npm install medusa-payment-cpay

# yarn
yarn add medusa-payment-cpay
```

Then register the provider in `medusa-config.ts`:

```ts
module.exports = defineConfig({
  // ...
  modules: [
    {
      resolve: "@medusajs/medusa/payment",
      options: {
        providers: [
          {
            resolve: "medusa-payment-cpay",
            id: "cpay",
            options: {
              merchantId: process.env.CPAY_MERCHANT_ID,
              merchantName: process.env.CPAY_MERCHANT_NAME,
              checksumKey: process.env.CPAY_CHECKSUM_KEY,
              paymentUrl: process.env.CPAY_PAYMENT_URL,
              callbackBaseUrl: process.env.CPAY_CALLBACK_BASE_URL,
              storefrontUrl: process.env.CPAY_STOREFRONT_URL,
            },
          },
        ],
      },
    },
  ],
})
```

You still need to add the **webhook route** manually (Medusa API routes must live in your project). Copy the webhook file into your project:

```bash
mkdir -p src/api/webhooks/cpay
cp node_modules/medusa-payment-cpay/dist/webhook.js src/api/webhooks/cpay/route.ts
```

Or create `src/api/webhooks/cpay/route.ts` yourself using the reference in this package (see `src/webhook.ts`).

### Option B: Copy files directly (no npm)

Copy the `src/` files into your Medusa project:

```
your-medusa-project/src/
  modules/cpay/
    index.ts      <- src/provider.ts (rename to index.ts)
    service.ts    <- src/service.ts
    checksum.ts   <- src/checksum.ts
    types.ts      <- src/types.ts
  api/webhooks/cpay/
    route.ts      <- src/webhook.ts (rename to route.ts)
  subscribers/
    cpay-auto-capture.ts  <- src/subscribers/cpay-auto-capture.ts  (new in v1.1.0)
```

Then register with a local path:

```ts
{
  resolve: "./src/modules/cpay",
  id: "cpay",
  options: { ... }
}
```

### Add body parser middleware

cPay sends POST data as `application/x-www-form-urlencoded`. Add to your `src/api/middlewares.ts`:

```ts
import { defineMiddlewares } from "@medusajs/framework/http"
import { urlencoded } from "express"

export default defineMiddlewares({
  routes: [
    // ... your existing routes
    {
      matcher: "/webhooks/cpay",
      method: ["POST"],
      middlewares: [urlencoded({ extended: true })],
    },
  ],
})
```

### Environment variables

```env
# Required
CPAY_MERCHANT_ID=123456                    # PayToMerchant value (from bank)
CPAY_MERCHANT_NAME=YourStoreName           # MerchantName (from bank)
CPAY_CHECKSUM_KEY=TEST_PASS                # TEST_PASS for testing, production key from bank
CPAY_CALLBACK_BASE_URL=https://api.example.com  # Your Medusa backend URL
CPAY_STOREFRONT_URL=https://example.com          # Your storefront URL

# Optional (defaults shown)
CPAY_PAYMENT_URL=https://www.cpay.com.mk/client/Page/default.aspx?xml_id=/mk-MK/.loginToPay/.simple/
```

### Enable in Medusa Admin

Go to **Settings > Regions > [Your Region] > Payment Providers** and enable **cpay**.

## Storefront Integration

See the `storefront/` directory for reference implementations:

- **`cpay-payment-button.tsx`** -- Hidden form + redirect button
- **`cpay-callback-page.tsx`** -- Callback handler after cPay redirect

### Payment Button

When cPay is selected, the payment button must create a hidden HTML form and submit it via POST. The form parameters come from `session.data.cpay_form_params`:

```tsx
const activeSession = cart.payment_collection?.payment_sessions?.find(
  (s) => s.status === "pending"
)

if (isCPay(activeSession?.provider_id)) {
  const { cpay_form_params, cpay_payment_url } = activeSession.data

  return (
    <form ref={formRef} action={cpay_payment_url} method="POST">
      {Object.entries(cpay_form_params).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <button type="submit">Pay with card</button>
    </form>
  )
}
```

### Callback Page

Create a route at `/payment/cpay/callback`. The webhook redirects the browser here with query params:

| Param | Value |
|-------|-------|
| `cpay_status` | `"success"` or `"fail"` |
| `ref` | Details2 reference |
| `error` | Error message (on failure) |

On success, call your cart completion function (e.g., `placeOrder()`). On failure, show error with retry option.

### Payment Info Map

```tsx
export const paymentInfoMap = {
  pp_cpay_cpay: {
    title: "Pay with card",
    icon: <CreditCard />,
    description: "Pay online with debit or credit card via cPay.",
  },
}

export const isCPay = (providerId?: string) => providerId?.startsWith("pp_cpay")
```

### `expected_amount` contract

When the storefront initiates a cPay session, it **must** stamp `session.data.expected_amount` equal to the current cart total (in the same minor-unit representation the payment module uses). The webhook's amount-tampering guard compares `expected_amount` to the `AmountToPay` echoed back by cPay — without it, the guard cannot function and every cPay payment will be refused.

```ts
await sdk.store.payment.initiatePaymentSession(cart, {
  provider_id: "pp_cpay_cpay",
  data: { expected_amount: cart.total },
})
```

This contract was optional in v1.0.x and is mandatory from v1.1.0 onward.

## Advanced: Using exports

The package exports utilities for custom integrations:

```ts
// Default: ModuleProvider (for medusa-config.ts)
import cpayProvider from "medusa-payment-cpay"

// Checksum utilities (for custom webhook handlers)
import { generateChecksum, validateReturnChecksum } from "medusa-payment-cpay/checksum"

// Types
import type { CPayOptions, CPaySessionData } from "medusa-payment-cpay"
```

## Checksum Algorithm

Implements the MD5 checksum from cPay spec Appendix A:

```
Header      = NN + ParamName1,ParamName2,..., + LLL1LLL2...LLLN
InputString = Header + Value1 + Value2 + ... + ValueN + ChecksumAuthKey
CheckSum    = MD5(UTF-8(InputString))   // 32-char uppercase hex
```

- **Request checksum**: merchant sends with payment request
- **Return checksum**: cPay sends back (first two params swapped + cPayPaymentRef added)
- **Validation is mandatory** -- without it, attackers could fake payments

Unit tests verify against both official examples from the specification.

## Security-Critical Webhook Behaviours

The webhook is intentionally strict. Every guard below exists because a specific attack or money-loss scenario was found during security review. **Adopters must not remove or weaken any of these** — each one is the only line of defence for the scenario described.

1. **3-identifier check on `status=ok`.** If cPay returns `status=ok` but any of `resource_id`, `Details2`, or `cPayPaymentRef` is missing, the webhook rejects the callback.
   *Attack if removed:* The webhook authorises a payment with no way to correlate it back to a cart, producing "money taken, no order" states that are invisible to both merchant and customer.

2. **`expected_amount` mandatory presence.** Sessions without a pre-stamped `expected_amount` are refused at webhook time.
   *Attack if removed:* With a leaked checksum key, an attacker can authorise a 1 MKD charge for a 10,000 MKD cart because nothing anchors the expected amount before redirect.

3. **`expected_amount === AmountToPay` match.** The amount echoed back by cPay must equal the amount the session was created with.
   *Attack if removed:* An attacker replays or tampers with the return redirect to swap the amount, under-paying the cart while the order still completes.

4. **Idempotency on `cPayPaymentRef`.** Duplicate PUSHes for the same payment reference are treated as no-ops.
   *Attack if removed:* A replayed PUSH double-authorises the payment, corrupting order state and — depending on downstream logic — double-capturing funds.

5. **`updatePaymentSession` failure → fail redirect (never success).** If persisting the authorised session fails, the customer is sent to the fail page.
   *Attack if removed:* The customer sees a success screen and believes the order is placed, but the session is not persisted — a silent failure that causes refund disputes.

6. **GET handler removed — POST-only.** The webhook endpoint only accepts POST. cPay's merchant configuration should set both the PUSH and browser-redirect URLs to POST.
   *Attack if removed:* Checksum, `AmountToPay`, `cPayPaymentRef`, and other sensitive payment params leak into proxy, CDN, and server access logs via the query string — usable for offline checksum analysis or replay.

## Auto-Capture Subscriber

**Why it's needed.** cPay's default transaction type is **one-step purchase**: money is debited from the cardholder at the gateway as soon as the card is submitted. Medusa v2's `cart.complete()` workflow, however, only marks the payment as `authorized` — it never issues a capture. Without a subscriber, every successful cPay order sits in `payment_status=authorized` forever while the funds are already settled with the merchant. Reconciliation, refunds, and accounting all break.

**What it does.** The subscriber listens to `order.placed` and calls `capturePayment` for any payment whose `provider_id` starts with `pp_cpay_`. It is a strict no-op for every other provider — COD, manual, and any future provider are untouched.

**Where it lives.** The file ships in this package at `src/subscribers/cpay-auto-capture.ts`. Medusa v2 subscribers must live inside the adopter's own project, so copy it alongside the provider and webhook:

```
src/
  modules/cpay/           # copied from this package
  api/webhooks/cpay/
    route.ts              # copied from this package
  subscribers/
    cpay-auto-capture.ts  # copied from this package  ← new in v1.1.0
```

After copying, the subscriber is auto-loaded by Medusa on the next boot — no registration required.

## Testing

```bash
# Run checksum tests
npm test
```

1. Set `CPAY_CHECKSUM_KEY=TEST_PASS` for the testing period
2. cPay provides a 1-month testing window from merchant definition
3. Test transactions can be submitted from any domain during this period
4. After going live, switch to the production key from the bank
5. After going live, payments only work from your registered domain

## Important Notes (from cPay spec)

| Rule | Detail |
|------|--------|
| No iframes/popups | cPay form must open as full page redirect |
| Currency | Only MKD (Macedonian Denar) |
| Amount format | Multiplied by 100, last two digits always `00` |
| Details2 | Unique per payment, max 10 chars alphanumeric |
| PUSH notifications | Only on ports 80/443, valid SSL, static IP |
| Domain restriction | After test period, only registered domain works |
| HTTP Referer | Must be present (form POST handles this) |
| Forbidden chars | `'` and `@@` trigger IP block by cPay |
| ReturnCheckSum | **Must validate** -- prevents fake success callbacks |

## File Structure

```
medusa-payment-cpay/
  package.json
  tsconfig.json
  jest.config.js
  src/
    index.ts              # Main entry point + re-exports
    provider.ts           # ModuleProvider registration
    service.ts            # AbstractPaymentProvider implementation
    checksum.ts           # MD5 checksum generation & validation
    types.ts              # TypeScript types
    webhook.ts            # Webhook route (copy to src/api/webhooks/cpay/route.ts)
    __tests__/
      checksum.test.ts    # 13 tests against spec examples
  storefront/
    cpay-payment-button.tsx  # Reference: redirect button
    cpay-callback-page.tsx   # Reference: callback page
```

## License

MIT
