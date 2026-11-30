# medusa-payment-cpay

cPay payment plugin for [MedusaJS v2](https://medusajs.com). Integrates the [cPay](https://www.cpay.com.mk) card payment gateway used in North Macedonia.

The plugin ships three parts, and Medusa loads all of them automatically:

- a **Payment Module Provider** (`cpay`) that builds the signed cPay payment form,
- the **webhook route** `POST /webhooks/cpay` that validates cPay's response, authorizes the payment and places the order,
- a **subscriber** that captures the payment in Medusa when the order is placed.

Built against the **cPay Merchant Integration Specification** v2.6.8 (MD5 checksum, default) with opt-in support for v3.5 (SHA256 checksum).

Supported cards: MasterCard, Maestro, Visa, Diners Club, Domestic cards.

> **Upgrading from 1.x?** Read [Upgrade from 1.x](#upgrade-from-1x) first. 2.0 is a breaking release.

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
     |                 |      (authorize session, place order)    |
     |                 |                    |---- 200 OK -------->|
     |<--------------------------- browser redirect --------------|
     |                 |                    |                     |
     |--- callback --->|  (order_id is in the URL)                |
     |<-- confirmation-|                    |                     |
```

The order is placed by the backend when cPay's notification arrives. It does not depend on the customer's browser returning to your storefront.

## Requirements

- Medusa `>= 2.13.0` (built and unit-tested with 2.13.0 and 2.23.1)
- The Node.js version that your Medusa version requires (Medusa 2.23 needs Node 22.22 or later). To build the plugin from source you need Node 22.
- A cPay merchant account (merchant ID, merchant name, checksum key from your bank)

## Installation

```bash
npm install medusa-payment-cpay
```

Register the plugin **and** the provider in `medusa-config.ts`. The plugin entry loads the webhook route and the subscriber. The provider entry is still necessary: Medusa does not register module providers of a plugin automatically.

```ts
module.exports = defineConfig({
  // ...
  plugins: [
    {
      resolve: "medusa-payment-cpay",
      options: {},
    },
  ],
  modules: [
    {
      resolve: "@medusajs/medusa/payment",
      options: {
        providers: [
          {
            resolve: "medusa-payment-cpay/providers/cpay",
            id: "cpay",
            options: {
              merchantId: process.env.CPAY_MERCHANT_ID,
              merchantName: process.env.CPAY_MERCHANT_NAME,
              checksumKey: process.env.CPAY_CHECKSUM_KEY,
              paymentUrl: process.env.CPAY_PAYMENT_URL,
              callbackBaseUrl: process.env.CPAY_CALLBACK_BASE_URL,
              // optional
              checksumAlgorithm: process.env.CPAY_CHECKSUM_ALGORITHM, // "md5" (default) | "sha256"
              isSimple: process.env.CPAY_IS_SIMPLE === "true",
            },
          },
        ],
      },
    },
  ],
})
```

### Environment variables

```bash
CPAY_MERCHANT_ID=123456                    # PayToMerchant value (from bank)
CPAY_MERCHANT_NAME=YourStoreName           # MerchantName (from bank)
CPAY_CHECKSUM_KEY=TEST_PASS                # TEST_PASS for testing, production key from bank
CPAY_PAYMENT_URL=https://www.cpay.com.mk/client/Page/default.aspx?xml_id=/mk-MK/.loginToPay/.simple/
CPAY_CALLBACK_BASE_URL=https://api.example.com  # Your Medusa backend URL
CPAY_STOREFRONT_URL=https://example.com         # Your storefront URL

# Optional
CPAY_CHECKSUM_ALGORITHM=md5                # md5 (default) or sha256
CPAY_IS_SIMPLE=false                       # true: send isSimple=true (specification v3.x)
```

The webhook route cannot read provider options. It reads these variables directly from the environment:

| Variable | Used for |
|---|---|
| `CPAY_CHECKSUM_KEY` | Validation of the ReturnCheckSum. Must be the provider's `checksumKey`. |
| `CPAY_CHECKSUM_ALGORITHM` | Must be the provider's `checksumAlgorithm`. A mismatch is reported in the log as a configuration error. |
| `CPAY_STOREFRONT_URL` | Browser redirect after payment. Falls back to the first entry of `STORE_CORS`. |

Use the same environment variables for the provider options, as in the example above, so that the two cannot differ.

cPay posts `application/x-www-form-urlencoded` data. Medusa parses it by default, so no middleware is necessary.

### Enable in Medusa Admin

Go to **Settings > Regions > [Your Region] > Payment Providers** and enable **cpay**.

### cPay specification versions

| | v2.6.x (default) | v3.x (opt-in) |
|---|---|---|
| Checksum | MD5, `checksumAlgorithm: "md5"` | HMAC-SHA256, `checksumAlgorithm: "sha256"` |
| `isSimple` parameter | not sent | `isSimple: true` |
| Payment URL | the URL from your bank | `https://vpos.cpay.com.mk/mk-MK` (also `en-US`, `bg-BG`, `sq-AL`) |

The SHA256 implementation matches the example in Appendix A of specification v3.5, but it was **not yet run against the cPay system**. Ask your bank which version your merchant account uses, and test with `TEST_PASS` before you go live.

## Storefront Integration

See the `storefront/` directory for reference implementations:

- **`cpay-payment-button.tsx`** — hidden form + redirect button
- **`cpay-callback-page.tsx`** — callback handler after the cPay redirect

### Payment Button

When cPay is selected, the payment button must submit a hidden HTML form via POST. The form parameters come from `session.data.cpay_form_params`:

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

Initiate the session in the usual way. The provider sets the amount itself; the storefront sends no cPay data:

```ts
await sdk.store.payment.initiatePaymentSession(cart, { provider_id: "pp_cpay_cpay" })
```

### Callback Page

Create a route at `/payment/cpay/callback`. The webhook redirects the browser here with query params:

| Param | Value |
|-------|-------|
| `cpay_status` | `"success"` or `"fail"` |
| `ref` | Details2 reference |
| `order_id` | ID of the order that the webhook placed (success only) |
| `error` | Error message (on failure) |

- `success` with `order_id`: the order exists. Clear the cart cookie and go to the confirmation page. **Do not complete the cart again.**
- `success` without `order_id`: the payment is authorized, but the webhook could not place the order. Complete the cart from the storefront as a fallback.
- `fail`: show the error with a retry option.

Treat these query params as display hints only. They are not signed. Read the order from Medusa before you show a confirmation.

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

## Refunds

**`refundPayment` only records the refund in Medusa. It does not move money.**

Make the refund in the cPay merchant portal (or through your bank) first, then record it in Medusa Admin. An automatic refund needs cPay's credit transaction (`TransactionType=004`), which requires a separate contract with the bank and is not implemented.

## Capture

cPay's default transaction is a one-step purchase: the card is charged at the gateway. Medusa only marks the payment as `authorized` when the cart is completed. The plugin's subscriber listens to `order.placed` and captures every `pp_cpay_*` payment of the order (a local state change, no call to cPay). Other providers are not touched.

## Webhook Behaviour

A cPay response has no field that says if the payment succeeded. The only signal is which URL cPay calls (`PaymentOKURL` or `PaymentFailURL`). The webhook is strict for this reason. Do not remove these checks:

1. **ReturnCheckSum validation.** Every security-critical field must be in the signed header, every declared field must be in the body, and the lengths must match.
2. **`status` must be `ok` or `fail`.** Any other value does nothing.
3. **The session comes from signed data.** The session ID is read from `PaymentOKURL` in the signed body, not from the request query.
4. **`expected_amount` must be present and equal to `AmountToPay`.**
5. **`cPayPaymentRef` is required for success.** cPay generates it only when card data was submitted.
6. **Success and failure cannot contradict each other** for the same `cPayPaymentRef`.
7. **Repeated notifications are no-ops.** cPay repeats the PUSH (+15 s, +5 min, +1 h).
8. **A failed session update gives a fail redirect,** never a success page.
9. **POST only.** A GET handler would put checksum parameters into access logs.

When the customer may have been charged but the webhook cannot continue, it writes one log line that starts with `[cpay-deadletter]`. Set an alert on this text and reconcile these payments by hand with `Details2`, `cPayPaymentRef` and the amount.

The order gets `cpay_details2`, `cpay_payment_ref`, `cpay_amount` and `cpay_authorized_at` in `order.metadata`. The full cPay response stays on the payment session (`data.cpay_response`).

## Checksum Algorithm

```
Header      = NN + ParamName1,ParamName2,..., + LLL1LLL2...LLLN

md5:     CheckSum = MD5(UTF-8(Header + Values + ChecksumAuthKey))         // 32 chars, uppercase
sha256:  CheckSum = HMAC-SHA256(key = ChecksumAuthKey, Header + Values)   // 64 chars, lowercase
```

- **Request checksum**: merchant sends with payment request
- **Return checksum**: cPay sends back (first two params swapped + cPayPaymentRef added)

The utilities are exported for custom integrations:

```ts
import { generateChecksum, validateReturnChecksum } from "medusa-payment-cpay/lib/checksum"
import type { CPayOptions, CPaySessionData } from "medusa-payment-cpay/lib/types"
```

## Upgrade from 1.x

2.0 is a Medusa plugin. 1.x was a provider package with files that you copied by hand.

1. **Delete the copied files** from your project: `src/api/webhooks/cpay/route.ts` and `src/subscribers/cpay-auto-capture.ts`. If they stay, the route conflicts with the plugin's route and the subscriber runs two times. If you copied the provider (Option B of 1.x), delete `src/modules/cpay/` too.
2. **Remove the `urlencoded` middleware** for `/webhooks/cpay` from `src/api/middlewares.ts`.
3. **Change `medusa-config.ts`:** add the `plugins` entry, and change the provider `resolve` from `medusa-payment-cpay` (or `./src/modules/cpay`) to `medusa-payment-cpay/providers/cpay`. Keep `id: "cpay"`, so the provider ID stays `pp_cpay_cpay` and existing payments still resolve.
4. **Update the storefront callback page:** when `order_id` is in the URL, go to the confirmation page and do not complete the cart again.
5. **Stop sending `data.expected_amount`** when you initiate the session. The provider sets it.
6. Imports changed: `medusa-payment-cpay/checksum` is now `medusa-payment-cpay/lib/checksum`. The package has no root export.

Behaviour changes that you can notice:

- `Country` is sent as an ISO 3166-1 numeric code (`807`), `Telephone` as digits only. A `Zip`, `Country` or `Telephone` value that does not fit the cPay format is not sent.
- MKD and ALL amounts are rounded to a whole unit (cPay rejects other amounts). The original amount is kept in `session.data.raw_amount_before_rounding`.
- Medusa's generic `/hooks/payment/cpay_cpay` route answers `not_supported`. Point cPay only at `/webhooks/cpay` (the provider builds these URLs).
- Payment sessions that were started on 1.x and return after the upgrade are still found.

## Testing

```bash
npm test          # checksum, provider and webhook tests
npm run typecheck
npm run build     # medusa plugin:build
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
| Currency | MKD for banks in North Macedonia; ALL or EUR for banks in Albania |
| Amount format | Multiplied by 100. For MKD and ALL the last two digits are always `00` |
| Details2 | Unique per payment, max 10 chars alphanumeric |
| PUSH notifications | Only on ports 80/443, valid SSL, static IP |
| Domain restriction | After test period, only registered domain works |
| Forbidden chars | `'` and `@@` trigger IP block by cPay |
| ReturnCheckSum | **Must validate** — prevents fake success callbacks |

## File Structure

```
medusa-payment-cpay/
  src/
    providers/cpay/
      index.ts               # ModuleProvider registration
      service.ts             # AbstractPaymentProvider implementation
    api/webhooks/cpay/
      route.ts               # POST /webhooks/cpay
    subscribers/
      cpay-auto-capture.ts   # Captures cPay payments on order.placed
    lib/
      checksum.ts            # Checksum generation & validation (MD5, SHA256)
      types.ts               # TypeScript types
  tests/                     # Checksum, provider and webhook tests
  storefront/
    cpay-payment-button.tsx  # Reference: redirect button
    cpay-callback-page.tsx   # Reference: callback page
```

## Security

To report a vulnerability, see [SECURITY.md](./SECURITY.md).

## License

MIT
