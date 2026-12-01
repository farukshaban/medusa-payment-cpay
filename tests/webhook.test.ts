/**
 * Behaviour tests for POST /webhooks/cpay with a fake Medusa container.
 */
import { generateChecksum } from "../src/lib/checksum"

const runWorkflow = jest.fn()
jest.mock("@medusajs/medusa/core-flows", () => ({
  completeCartWorkflow: () => ({ run: runWorkflow }),
}))

import { POST } from "../src/api/webhooks/cpay/route"

const KEY = "TEST_PASS"
const BASE = "https://api.shop.test/webhooks/cpay"

function signedBody(
  over: Record<string, string> = {},
  opts: { sid?: string | null } = {}
): Record<string, string> {
  const sid = opts.sid === undefined ? "payses_1" : opts.sid
  const q = `ref=Ab12Cd34Ef${sid ? `&sid=${sid}` : ""}`
  const fields: Record<string, string> = {
    PaymentFailURL: `${BASE}?${q}&status=fail`,
    PaymentOKURL: `${BASE}?${q}&status=ok`,
    AmountToPay: "41000",
    AmountCurrency: "MKD",
    PayToMerchant: "1000000003",
    Details1: "Online purchase",
    Details2: "Ab12Cd34Ef",
    MerchantName: "Shop",
    cPayPaymentRef: "777001",
    ...over,
  }
  const { header, checksum } = generateChecksum(
    Object.entries(fields).map(([name, value]) => ({ name, value })),
    KEY
  )
  return { ...fields, ReturnCheckSumHeader: header, ReturnCheckSum: checksum }
}

function setup(sessionOver: Record<string, any> = {}) {
  const sessions: any[] = [
    {
      id: "payses_1",
      amount: 410,
      currency_code: "mkd",
      provider_id: "pp_cpay_cpay",
      payment_collection_id: "paycol_1",
      data: { details2: "Ab12Cd34Ef", expected_amount: "41000", status: "pending" },
      ...sessionOver,
    },
    {
      id: "payses_other",
      amount: 1,
      currency_code: "mkd",
      provider_id: "pp_cpay_cpay",
      payment_collection_id: "paycol_2",
      data: { details2: "ZZZZZZZZZZ", expected_amount: "100", status: "pending" },
    },
  ]
  const state = { cartCompleted: false, orderMetadata: {} as Record<string, unknown> }
  const paymentModule = {
    listPaymentSessions: jest.fn(async (filter: any) =>
      filter?.id ? sessions.filter((s) => s.id === filter.id) : sessions
    ),
    updatePaymentSession: jest.fn(async (update: any) => {
      Object.assign(sessions.find((s) => s.id === update.id), { data: update.data })
    }),
  }
  const orderModule = {
    updateOrders: jest.fn(async ([o]: any[]) => {
      state.orderMetadata = o.metadata
    }),
  }
  const query = {
    graph: jest.fn(async ({ entity }: any) => {
      if (entity === "payment_collection")
        return { data: [{ id: "paycol_1", cart: { id: "cart_1", completed_at: state.cartCompleted ? "x" : null } }] }
      if (entity === "order_cart") return { data: state.cartCompleted ? [{ order_id: "order_1" }] : [] }
      return { data: [{ id: "order_1", metadata: state.orderMetadata }] }
    }),
  }
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  runWorkflow.mockReset().mockImplementation(async () => {
    state.cartCompleted = true
    return { result: { id: "order_1" } }
  })
  const scope = {
    resolve: (key: string) =>
      ({ logger, payment: paymentModule, order: orderModule, query } as any)[key],
  }

  const call = async (status: string | undefined, body: Record<string, string>, query_: Record<string, string> = {}) => {
    const res: any = { statusCode: 0, body: "" }
    res.status = (c: number) => ((res.statusCode = c), res)
    res.setHeader = () => res
    res.send = (b: string) => ((res.body = b), res)
    await POST({ body, query: { ...(status ? { status } : {}), ...query_ }, scope } as any, res)
    const url = new URL(/location\.replace\("([^"]+)"\)/.exec(res.body)![1])
    return { statusCode: res.statusCode, redirect: url.searchParams, html: res.body as string }
  }
  return { sessions, session: sessions[0], paymentModule, orderModule, logger, call }
}

beforeEach(() => {
  process.env.CPAY_CHECKSUM_KEY = KEY
  process.env.CPAY_STOREFRONT_URL = "https://shop.test"
  delete process.env.CPAY_CHECKSUM_ALGORITHM
})

describe("POST /webhooks/cpay", () => {
  test("ok: authorizes the session, places the order, redirects with the order ID", async () => {
    const t = setup()
    const r = await t.call("ok", signedBody())

    expect(r.statusCode).toBe(200)
    expect(r.redirect.get("cpay_status")).toBe("success")
    expect(r.redirect.get("order_id")).toBe("order_1")
    expect(t.session.data).toMatchObject({
      cpay_authorized: true,
      cpay_payment_ref: "777001",
      status: "authorized",
    })
    // The Payment Module rejects an update without these fields
    expect(t.paymentModule.updatePaymentSession.mock.calls[0][0]).toMatchObject({
      amount: 410,
      currency_code: "mkd",
      provider_id: "pp_cpay_cpay",
    })
    expect(t.orderModule.updateOrders.mock.calls[0][0][0].metadata).toMatchObject({
      cpay_details2: "Ab12Cd34Ef",
      cpay_payment_ref: "777001",
    })
    // The checksum must not go to client-readable order metadata
    expect(JSON.stringify(t.orderModule.updateOrders.mock.calls[0][0])).not.toContain("ReturnCheckSum")
  })

  test("the response navigates one time only", async () => {
    const r = await setup().call("ok", signedBody())
    expect(r.html.match(/location\.replace/g)).toHaveLength(1)
    expect(r.html).not.toContain("location.href")
    expect(r.html).toMatch(/<noscript><meta http-equiv="refresh"/)
  })

  test("a repeated ok callback does not authorize or complete again", async () => {
    const t = setup()
    await t.call("ok", signedBody())
    const r = await t.call("ok", signedBody())

    expect(r.redirect.get("cpay_status")).toBe("success")
    expect(r.redirect.get("order_id")).toBe("order_1")
    expect(t.paymentModule.updatePaymentSession).toHaveBeenCalledTimes(1)
    expect(runWorkflow).toHaveBeenCalledTimes(1)
    expect(t.orderModule.updateOrders).toHaveBeenCalledTimes(1)
  })

  test("fail: records the failure and does not authorize", async () => {
    const t = setup()
    const r = await t.call("fail", signedBody())

    expect(r.statusCode).toBe(200)
    expect(r.redirect.get("cpay_status")).toBe("fail")
    expect(t.session.data).toMatchObject({
      cpay_failed: true,
      cpay_payment_ref_on_fail: "777001",
      status: "failed",
    })
    expect(t.session.data.cpay_authorized).toBeUndefined()
    expect(runWorkflow).not.toHaveBeenCalled()
  })

  test("ok is refused for a payment reference that cPay reported as failed", async () => {
    const t = setup()
    await t.call("fail", signedBody())
    const r = await t.call("ok", signedBody())

    expect(r.redirect.get("cpay_status")).toBe("fail")
    expect(t.session.data.cpay_authorized).toBeUndefined()
    expect(runWorkflow).not.toHaveBeenCalled()
  })

  test("ok with a new payment reference is accepted after a failed attempt", async () => {
    const t = setup()
    await t.call("fail", signedBody())
    const r = await t.call("ok", signedBody({ cPayPaymentRef: "777002" }))

    expect(r.redirect.get("cpay_status")).toBe("success")
    expect(t.session.data).toMatchObject({ cpay_authorized: true, cpay_failed: false })
  })

  test("ok is refused for every failed reference, not only the first", async () => {
    const t = setup()
    await t.call("fail", signedBody())
    await t.call("fail", signedBody({ cPayPaymentRef: "777002" }))
    expect(t.session.data.cpay_failed_refs).toEqual(["777001", "777002"])

    const r = await t.call("ok", signedBody({ cPayPaymentRef: "777002" }))

    expect(r.redirect.get("cpay_status")).toBe("fail")
    expect(t.session.data.cpay_authorized).toBeUndefined()
    expect(runWorkflow).not.toHaveBeenCalled()
  })

  test("a cPayPaymentRef that cPay did not sign is ignored", async () => {
    const t = setup()
    // A cancel on the first cPay screen: signed, but without cPayPaymentRef
    const { cPayPaymentRef: _omit, ...cancel } = signedBody()
    const fields = Object.entries(cancel).filter(([k]) => !k.startsWith("ReturnCheckSum"))
    const { header, checksum } = generateChecksum(
      fields.map(([name, value]) => ({ name, value })),
      KEY
    )
    const forged = {
      ...Object.fromEntries(fields),
      ReturnCheckSumHeader: header,
      ReturnCheckSum: checksum,
      cPayPaymentRef: "999999",
    }

    const r = await t.call("ok", forged)

    expect(r.redirect.get("cpay_status")).toBe("fail")
    expect(t.session.data.cpay_authorized).toBeUndefined()
    expect(runWorkflow).not.toHaveBeenCalled()
  })

  test("fail does not overwrite an authorized payment", async () => {
    const t = setup()
    await t.call("ok", signedBody())
    await t.call("fail", signedBody())

    expect(t.session.data.cpay_authorized).toBe(true)
    expect(t.session.data.status).toBe("authorized")
    expect(t.paymentModule.updatePaymentSession).toHaveBeenCalledTimes(1)
  })

  test("a missing or unknown status does nothing", async () => {
    for (const status of [undefined, "OK", "yes"]) {
      const t = setup()
      const r = await t.call(status, signedBody())
      expect(r.redirect.get("cpay_status")).toBe("fail")
      expect(t.paymentModule.updatePaymentSession).not.toHaveBeenCalled()
    }
  })

  test("an invalid checksum is refused", async () => {
    const t = setup()
    const r = await t.call("ok", { ...signedBody(), AmountToPay: "41000", ReturnCheckSum: "0".repeat(32) })
    expect(r.redirect.get("cpay_status")).toBe("fail")
    expect(t.paymentModule.listPaymentSessions).not.toHaveBeenCalled()
  })

  test("a changed amount with the correct key is refused (amount guard)", async () => {
    const t = setup()
    const r = await t.call("ok", signedBody({ AmountToPay: "100" }))
    expect(r.redirect.get("cpay_status")).toBe("fail")
    expect(t.paymentModule.updatePaymentSession).not.toHaveBeenCalled()
  })

  test("a session without expected_amount is refused", async () => {
    const t = setup({ data: { details2: "Ab12Cd34Ef" } })
    const r = await t.call("ok", signedBody())
    expect(r.redirect.get("cpay_status")).toBe("fail")
    expect(t.paymentModule.updatePaymentSession).not.toHaveBeenCalled()
  })

  test("ok without cPayPaymentRef is refused", async () => {
    const t = setup()
    const { cPayPaymentRef, ...rest } = signedBody()
    const { header, checksum } = generateChecksum(
      Object.entries(rest)
        .filter(([n]) => !n.startsWith("ReturnCheckSum"))
        .map(([name, value]) => ({ name, value })),
      KEY
    )
    const r = await t.call("ok", { ...rest, ReturnCheckSumHeader: header, ReturnCheckSum: checksum })
    expect(r.redirect.get("cpay_status")).toBe("fail")
    expect(t.paymentModule.updatePaymentSession).not.toHaveBeenCalled()
  })

  test("the session ID in the request query is ignored", async () => {
    const t = setup()
    await t.call("ok", signedBody(), { sid: "payses_other" })
    expect(t.session.data.cpay_authorized).toBe(true)
    expect(t.sessions[1].data.cpay_authorized).toBeUndefined()
  })

  test("a signed session ID that belongs to a different Details2 is not used", async () => {
    const t = setup()
    const r = await t.call("ok", signedBody({}, { sid: "payses_other" }))
    // falls back to the Details2 lookup, never authorizes the other session
    expect(r.redirect.get("cpay_status")).toBe("success")
    expect(t.session.data.cpay_authorized).toBe(true)
    expect(t.sessions[1].data.cpay_authorized).toBeUndefined()
  })

  test("a session that 1.x created (no sid in the URL) is found by Details2", async () => {
    const t = setup()
    const r = await t.call("ok", signedBody({}, { sid: null }))
    expect(r.redirect.get("cpay_status")).toBe("success")
    expect(t.session.data.cpay_authorized).toBe(true)
  })

  test("a failed session update gives a fail redirect, not success", async () => {
    const t = setup()
    t.paymentModule.updatePaymentSession.mockRejectedValueOnce(new Error("db down"))
    const r = await t.call("ok", signedBody())
    expect(r.statusCode).toBe(200)
    expect(r.redirect.get("cpay_status")).toBe("fail")
    expect(runWorkflow).not.toHaveBeenCalled()
  })

  test("a failed order completion still gives success (the money is taken)", async () => {
    const t = setup()
    runWorkflow.mockReset().mockRejectedValue(new Error("stock"))
    const r = await t.call("ok", signedBody())
    expect(r.redirect.get("cpay_status")).toBe("success")
    expect(r.redirect.get("order_id")).toBeNull()
    expect(t.session.data.cpay_authorized).toBe(true)
    expect(t.logger.error).toHaveBeenCalledWith(expect.stringContaining("[cpay-deadletter]"))
  })

  test("SHA256 callbacks are accepted when the algorithm is configured", async () => {
    process.env.CPAY_CHECKSUM_ALGORITHM = "sha256"
    const t = setup()
    const { ReturnCheckSumHeader, ReturnCheckSum, ...fields } = signedBody()
    const signed = generateChecksum(
      Object.entries(fields).map(([name, value]) => ({ name, value })),
      KEY,
      "sha256"
    )
    const r = await t.call("ok", { ...fields, ReturnCheckSumHeader: signed.header, ReturnCheckSum: signed.checksum })
    expect(r.redirect.get("cpay_status")).toBe("success")
  })
})
