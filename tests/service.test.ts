import CPayProviderService from "../src/providers/cpay/service"
import { generateChecksum } from "../src/lib/checksum"
import { CPAY_PARAM_ORDER } from "../src/lib/types"

const options = {
  merchantId: "1000000003",
  merchantName: "Shop",
  checksumKey: "TEST_PASS",
  paymentUrl: "https://cpay.test/pay",
  callbackBaseUrl: "https://api.shop.test",
}
const logger = { warn: jest.fn() }
const provider = (extra: Record<string, unknown> = {}) =>
  new CPayProviderService({ logger }, { ...options, ...extra } as any)

const initiate = async (
  amount: number,
  currency_code = "mkd",
  context: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
) =>
  (
    await provider(extra).initiatePayment({
      amount,
      currency_code,
      context,
      data: { session_id: "payses_1" },
    } as any)
  ).data as any

describe("CPayProviderService", () => {
  test("a missing required option stops startup", () => {
    expect(() => new CPayProviderService({}, { ...options, checksumKey: "" } as any)).toThrow(/checksumKey/)
    expect(() => provider({ checksumAlgorithm: "sha1" })).toThrow(/algorithm/)
  })

  test("AmountToPay is the amount ×100", async () => {
    expect((await initiate(410)).cpay_form_params.AmountToPay).toBe("41000")
    // 19.99 * 100 is 1998.9999999999998 in floating point
    expect((await initiate(19.99, "eur")).cpay_form_params.AmountToPay).toBe("1999")
  })

  test("MKD is rounded to a whole unit and the original amount is kept", async () => {
    const data = await initiate(410.4)
    expect(data.cpay_form_params.AmountToPay).toBe("41000")
    expect(data.expected_amount).toBe("41000")
    expect(data.raw_amount_before_rounding).toBe("410.4")
    expect((await initiate(410)).raw_amount_before_rounding).toBeUndefined()
  })

  test("an amount that is zero, negative or not a number is refused", async () => {
    for (const bad of [0, -5, NaN, 0.2]) {
      await expect(initiate(bad)).rejects.toThrow(/amount/)
    }
  })

  test("the callback URLs carry the Medusa session ID and differ only in status", async () => {
    const { cpay_form_params: p, details2 } = await initiate(410)
    const ok = new URL(p.PaymentOKURL)
    expect(ok.pathname).toBe("/webhooks/cpay")
    expect(ok.searchParams.get("sid")).toBe("payses_1")
    expect(ok.searchParams.get("ref")).toBe(details2)
    expect(ok.searchParams.get("status")).toBe("ok")
    expect(p.PaymentFailURL).toBe(p.PaymentOKURL.replace("status=ok", "status=fail"))
    expect(details2).toMatch(/^[A-Za-z0-9]{10}$/)
  })

  test("the request checksum covers all sent parameters in cPay order", async () => {
    const { cpay_form_params: p } = await initiate(410, "mkd", {
      customer: { first_name: "Ana", last_name: "O'Neil", phone: "+389 70 123 456" },
      billing_address: { address_1: "Orce Nikolov 71", city: "Skopje", postal_code: "1000", country_code: "mk" },
      email: "ana@example.com",
    })
    expect(p).toMatchObject({
      LastName: "ONeil",
      Telephone: "38970123456",
      Zip: "1000",
      Country: "807",
      Email: "ana@example.com",
    })
    const signed = CPAY_PARAM_ORDER.filter((n) => p[n]).map((name) => ({ name, value: p[name] }))
    expect(generateChecksum(signed, options.checksumKey)).toEqual({
      header: p.CheckSumHeader,
      checksum: p.CheckSum,
    })
  })

  test("a value that does not fit a numeric field is omitted", async () => {
    const { cpay_form_params: p } = await initiate(410, "mkd", {
      billing_address: { postal_code: "SW1A 1AA", country_code: "xx", phone: "1234567890123456" },
    })
    expect(p.Zip).toBeUndefined()
    expect(p.Country).toBeUndefined()
    expect(p.Telephone).toBeUndefined()
    expect(p.CheckSumHeader).not.toMatch(/Zip|Country|Telephone/)
  })

  test("options: sha256 and isSimple", async () => {
    const md5 = (await initiate(410)).cpay_form_params
    expect(md5.CheckSum).toMatch(/^[0-9A-F]{32}$/)
    expect(md5.isSimple).toBeUndefined()

    const p = (await initiate(410, "mkd", {}, { checksumAlgorithm: "sha256", isSimple: true })).cpay_form_params
    expect(p.CheckSum).toMatch(/^[0-9a-f]{64}$/)
    expect(p.isSimple).toBe("true")
    expect(p.CheckSumHeader).not.toContain("isSimple")
  })

  test("session data from the storefront cannot authorize a payment", async () => {
    const clientData = {
      cpay_authorized: true,
      cpay_payment_ref: "1",
      authorized_at: "2026-01-01",
      captured_at: "2026-01-01",
      expected_amount: "100",
      details2: "AAAAAAAAAA",
    }
    const p = provider()
    const out = await p.initiatePayment({
      amount: 410,
      currency_code: "mkd",
      context: {},
      data: { ...clientData, session_id: "payses_1" },
    } as any)
    // The Payment Module stores this merge
    const stored = { ...clientData, ...out.data } as any

    expect((await p.authorizePayment({ data: stored } as any)).status).toBe("requires_more")
    expect((await p.getPaymentStatus({ data: stored } as any)).status).toBe("pending")
    expect(stored.expected_amount).toBe("41000")
    expect(stored.details2).not.toBe("AAAAAAAAAA")
  })

  test("authorizePayment needs the webhook's authorization", async () => {
    const p = provider()
    expect((await p.authorizePayment({ data: { status: "pending" } } as any)).status).toBe("requires_more")
    expect((await p.authorizePayment({ data: { cpay_authorized: true } } as any)).status).toBe("authorized")
  })

  test("the generic Medusa payment webhook is not supported", async () => {
    const result = await provider().getWebhookActionAndData({ data: {}, rawData: "", headers: {} } as any)
    expect(result.action).toBe("not_supported")
  })
})
