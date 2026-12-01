import { randomInt } from "crypto"
import {
  AbstractPaymentProvider,
  BigNumber,
  defaultCountries,
} from "@medusajs/framework/utils"
import type {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types"

import {
  generateChecksum,
  parseChecksumAlgorithm,
  type ChecksumAlgorithm,
} from "../../lib/checksum"
import type {
  CPayOptions,
  CPayRequestParams,
  CPaySessionData,
} from "../../lib/types"
import { CPAY_PARAM_ORDER } from "../../lib/types"

// cPay: "Last two digits must always be 00" for these currencies.
const WHOLE_UNIT_CURRENCIES = ["MKD", "ALL"]

/**
 * cPay Payment Provider for MedusaJS v2
 *
 * Implements a redirect-based payment flow:
 * 1. initiatePayment() — builds cPay form parameters + checksum
 * 2. Frontend redirects customer to cPay via hidden form POST
 * 3. Customer enters card details on cPay's secure page
 * 4. cPay sends PUSH notification + browser redirect to /webhooks/cpay
 * 5. The webhook validates ReturnCheckSum, authorizes the payment session
 *    and places the order
 */
class CPayProviderService extends AbstractPaymentProvider<CPayOptions> {
  static identifier = "cpay"

  private readonly algorithm_: ChecksumAlgorithm

  constructor(
    container: Record<string, unknown>,
    options: CPayOptions
  ) {
    super(container, options)
    this.validateOptions(options)
    this.algorithm_ = parseChecksumAlgorithm(options.checksumAlgorithm)
  }

  private validateOptions(options: CPayOptions) {
    const required: (keyof CPayOptions)[] = [
      "merchantId",
      "merchantName",
      "checksumKey",
      "paymentUrl",
      "callbackBaseUrl",
    ]
    for (const key of required) {
      if (!options[key]) {
        throw new Error(`cPay provider: missing required option "${key}"`)
      }
    }
  }

  /**
   * Generate a unique 10-char alphanumeric reference for Details2.
   * cPay spec: Details2 max length = 10, alphanumeric.
   */
  private generateDetails2(): string {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
    let result = ""
    for (let i = 0; i < 10; i++) {
      result += chars.charAt(randomInt(chars.length))
    }
    return result
  }

  /**
   * Build the ordered parameter array for checksum calculation.
   * Only includes non-empty parameters.
   */
  private buildChecksumParams(
    allParams: Record<string, string | undefined>
  ): { name: string; value: string }[] {
    return CPAY_PARAM_ORDER.filter(
      (name) => allParams[name] != null && allParams[name] !== ""
    ).map((name) => ({ name, value: allParams[name]! }))
  }

  /**
   * Truncate a string to maxLen characters, removing disallowed chars.
   * cPay blocks SQL injection patterns — avoid ' and @@.
   */
  private sanitize(value: string | undefined, maxLen: number): string {
    if (!value) return ""
    return value
      .replace(/'/g, "")
      .replace(/@@/g, "")
      .substring(0, maxLen)
  }

  /**
   * Digits of `value`, or "" when there are none or more than maxLen.
   * A numeric cPay field that does not fit is omitted, not sent malformed.
   */
  private digits(value: string | undefined, maxLen: number): string {
    const d = (value ?? "").replace(/\D/g, "")
    return d.length <= maxLen ? d : ""
  }

  /**
   * AmountToPay: the amount ×100. MKD and ALL must be whole units, so a
   * fractional total is rounded to the nearest unit (cPay rejects it
   * otherwise and the customer cannot pay).
   */
  private toCpayAmount(amount: unknown, currency: string): number {
    const raw = Number(amount)
    const cpayAmount = WHOLE_UNIT_CURRENCIES.includes(currency)
      ? Math.round(raw) * 100
      : Math.round(raw * 100)
    if (!Number.isFinite(raw) || cpayAmount <= 0) {
      throw new Error(
        `cPay cannot accept amount=${amount} ${currency}: it must be a positive number`
      )
    }
    return cpayAmount
  }

  // ---------------------------------------------------------------------------
  // AbstractPaymentProvider methods
  // ---------------------------------------------------------------------------

  async initiatePayment(
    input: InitiatePaymentInput
  ): Promise<InitiatePaymentOutput> {
    const { amount, currency_code, context } = input
    const options = this.config

    const details2 = this.generateDetails2()
    const currency = currency_code.toUpperCase()

    const cpayAmount = this.toCpayAmount(amount, currency)
    const amountToPay = String(cpayAmount)
    const wasRounded = Math.abs(cpayAmount - Number(amount) * 100) > 1e-6
    if (wasRounded) {
      ;(this.container as any).logger?.warn?.(
        `[cpay] Rounded amount ${amount} ${currency} to ${cpayAmount / 100}. ` +
          `Find the price or promotion that gave a fractional total.`
      )
    }

    // Callback URLs. `sid` is the Medusa payment session ID: cPay signs both
    // URLs in the ReturnCheckSum, so the webhook can read it from the signed
    // body and get the session directly. `ref` is a trace ID for the
    // storefront. `status` is the only thing that tells the two URLs apart.
    const callbackParams = new URLSearchParams({ ref: details2 })
    const sessionId = (input.data as any)?.session_id
    if (sessionId) callbackParams.set("sid", String(sessionId))
    const okUrl = `${options.callbackBaseUrl}/webhooks/cpay?${callbackParams}&status=ok`
    const failUrl = `${options.callbackBaseUrl}/webhooks/cpay?${callbackParams}&status=fail`

    // Extract optional customer details from context
    const customer = (context as any)?.customer ?? {}
    const billingAddress = (context as any)?.billing_address ?? {}
    const email: string = (context as any)?.email || customer.email || ""
    const alpha2 = String(billingAddress.country_code ?? "").toUpperCase()

    // Build all parameters (formats and lengths: specification v3.5, p. 6-8)
    const allParams: Record<string, string | undefined> = {
      PaymentOKURL: okUrl,
      PaymentFailURL: failUrl,
      AmountToPay: amountToPay,
      AmountCurrency: currency,
      PayToMerchant: options.merchantId,
      Details1: this.sanitize(
        (context as any)?.details1 || "Online purchase",
        32
      ),
      Details2: details2,
      MerchantName: options.merchantName,
      FirstName: this.sanitize(
        customer.first_name || billingAddress.first_name,
        64
      ),
      LastName: this.sanitize(
        customer.last_name || billingAddress.last_name,
        64
      ),
      Address: this.sanitize(billingAddress.address_1, 50),
      City: this.sanitize(billingAddress.city, 50),
      // Numeric only. A postal code with letters is omitted.
      Zip: /^[\d\s]*$/.test(billingAddress.postal_code ?? "")
        ? this.digits(billingAddress.postal_code, 16)
        : "",
      // ISO 3166-1 numeric, e.g. 807 for North Macedonia
      Country:
        defaultCountries.find((c) => c.alpha2.toUpperCase() === alpha2)
          ?.numeric ?? "",
      Telephone: this.digits(customer.phone || billingAddress.phone, 15),
      Email: email.length <= 64 ? this.sanitize(email, 64) : "",
    }

    // Optional fields from context
    if ((context as any)?.original_amount) {
      allParams.OriginalAmount = String((context as any).original_amount)
    }
    if ((context as any)?.original_currency) {
      allParams.OriginalCurrency = String((context as any).original_currency)
    }
    if ((context as any)?.fee) {
      allParams.Fee = String((context as any).fee)
    }

    // Generate checksum
    const checksumParams = this.buildChecksumParams(allParams)
    const { header, checksum } = generateChecksum(
      checksumParams,
      options.checksumKey,
      this.algorithm_
    )

    // Build the form parameters for the storefront
    const formParams: CPayRequestParams = {
      AmountToPay: amountToPay,
      AmountCurrency: currency,
      Details1: allParams.Details1!,
      Details2: details2,
      PayToMerchant: options.merchantId,
      MerchantName: options.merchantName,
      PaymentOKURL: okUrl,
      PaymentFailURL: failUrl,
      CheckSumHeader: header,
      CheckSum: checksum,
    }
    // Not part of the checksum (specification v3.5, p. 6)
    if (options.isSimple) formParams.isSimple = "true"

    // Add non-empty optional fields to form params
    const optionalFields = [
      "OriginalAmount", "OriginalCurrency", "Fee", "CRef",
      "TransactionType", "Installment", "RPRef",
      "FirstName", "LastName", "Address", "City",
      "Zip", "Country", "Telephone", "Email",
    ] as const
    for (const field of optionalFields) {
      if (allParams[field]) {
        ;(formParams as any)[field] = allParams[field]
      }
    }

    const sessionData = {
      cpay_form_params: formParams,
      cpay_payment_url: options.paymentUrl,
      details2,
      expected_amount: amountToPay,
      status: "pending",
      // Medusa stores `{ ...clientData, ...thisData }`, and the Store API
      // accepts any `data` from the storefront. Every key that the webhook or
      // this provider owns must be set here, so a client value cannot survive.
      cpay_authorized: false,
      cpay_payment_ref: null,
      cpay_response: null,
      authorized_at: null,
      captured_at: null,
      canceled_at: null,
      cpay_failed: false,
      cpay_payment_ref_on_fail: null,
      cpay_failed_refs: [],
      // Audit trail for reconciliation
      ...(wasRounded ? { raw_amount_before_rounding: String(amount) } : {}),
    }

    return { id: details2, data: sessionData }
  }

  async authorizePayment(
    input: AuthorizePaymentInput
  ): Promise<AuthorizePaymentOutput> {
    const data = input.data as unknown as CPaySessionData | undefined

    // If the webhook has already validated and authorized the payment
    if (data?.cpay_authorized) {
      return {
        status: "authorized",
        data: {
          ...(data as unknown as Record<string, unknown>),
          status: "authorized",
          authorized_at: data.authorized_at || new Date().toISOString(),
        },
      }
    }

    // Payment not yet authorized — customer needs to complete cPay flow
    return {
      status: "requires_more",
      data: (data as unknown as Record<string, unknown>) ?? {},
    }
  }

  async capturePayment(
    input: CapturePaymentInput
  ): Promise<CapturePaymentOutput> {
    // cPay one-step payments are auto-captured (purchase transaction).
    // No additional API call needed.
    return {
      data: {
        ...(input.data ?? {}),
        status: "captured",
        captured_at: new Date().toISOString(),
      },
    }
  }

  async refundPayment(
    input: RefundPaymentInput
  ): Promise<RefundPaymentOutput> {
    // RECORD ONLY: this does not move money. Make the refund in the cPay
    // merchant portal (or through the bank), then record it in Medusa.
    // An automatic refund needs the cPay credit transaction
    // (TransactionType=004), which requires a separate contract with the bank.
    return {
      data: {
        ...(input.data ?? {}),
        status: "refunded",
        refunded_at: new Date().toISOString(),
        refund_note:
          "Recorded in Medusa only. Make the refund in the cPay merchant portal.",
      },
    }
  }

  async cancelPayment(
    input: CancelPaymentInput
  ): Promise<CancelPaymentOutput> {
    return {
      data: {
        ...(input.data ?? {}),
        status: "canceled",
        canceled_at: new Date().toISOString(),
      },
    }
  }

  async deletePayment(
    input: DeletePaymentInput
  ): Promise<DeletePaymentOutput> {
    return { data: input.data ?? {} }
  }

  async getPaymentStatus(
    input: GetPaymentStatusInput
  ): Promise<GetPaymentStatusOutput> {
    const data = input.data as unknown as CPaySessionData | undefined
    if (!data) return { status: "pending" }

    if (data.captured_at) return { status: "captured" }
    if (data.canceled_at) return { status: "canceled" }
    if (data.cpay_authorized || data.authorized_at) return { status: "authorized" }
    return { status: "pending" }
  }

  async retrievePayment(
    input: RetrievePaymentInput
  ): Promise<RetrievePaymentOutput> {
    return { data: input.data ?? {} }
  }

  async updatePayment(
    input: UpdatePaymentInput
  ): Promise<UpdatePaymentOutput> {
    return { data: input.data ?? {} }
  }

  async getWebhookActionAndData(
    _payload: ProviderWebhookPayload["payload"]
  ): Promise<WebhookActionResult> {
    // cPay callbacks are handled by the plugin's /webhooks/cpay route, which
    // must also answer the customer's browser with a redirect page. Medusa's
    // generic /hooks/payment route cannot do that, and a callback body does
    // not say if the payment succeeded, so it is not supported here.
    return {
      action: "not_supported",
      data: { session_id: "", amount: new BigNumber(0) },
    }
  }
}

export default CPayProviderService
