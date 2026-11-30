/**
 * Unit tests for cPay checksum algorithm.
 *
 * MD5 vectors: cPay Merchant Integration Specification v2.6.8, Appendix A.
 * SHA256 vector: specification v3.5, Appendix A.
 */

import {
  buildChecksumHeader,
  buildInputString,
  computeChecksum,
  generateChecksum,
  parseChecksumAlgorithm,
  md5Hash,
  parseChecksumHeader,
  validateReturnChecksum,
} from "../src/lib/checksum"

describe("cPay Checksum — Spec Example 1 (8 params)", () => {
  const params = [
    { name: "PaymentOKURL", value: "https://bookstore/ok.html" },
    { name: "PaymentFailURL", value: "https://bookstore/fail.html" },
    { name: "AmountToPay", value: "12300" },
    { name: "AmountCurrency", value: "MKD" },
    { name: "PayToMerchant", value: "1000000003" },
    { name: "Details1", value: "purchase of books" },
    { name: "Details2", value: "Order 25467" },
    { name: "MerchantName", value: "Bookstore" },
  ]
  const checksumKey = "TEST_PASS"

  const expectedHeader =
    "08PaymentOKURL,PaymentFailURL,AmountToPay,AmountCurrency,PayToMerchant,Details1,Details2,MerchantName,025027005003010017011009"

  const expectedInputString =
    "08PaymentOKURL,PaymentFailURL,AmountToPay,AmountCurrency,PayToMerchant,Details1,Details2,MerchantName,025027005003010017011009https://bookstore/ok.htmlhttps://bookstore/fail.html12300MKD1000000003purchase of booksOrder 25467BookstoreTEST_PASS"

  const expectedChecksum = "34F2872495067872C7D11C4D0F6A3DE2"

  test("buildChecksumHeader produces correct header", () => {
    expect(buildChecksumHeader(params)).toBe(expectedHeader)
  })

  test("buildInputString produces correct input", () => {
    const header = buildChecksumHeader(params)
    expect(buildInputString(header, params, checksumKey)).toBe(expectedInputString)
  })

  test("generateChecksum produces correct MD5 hash", () => {
    const { header, checksum } = generateChecksum(params, checksumKey)
    expect(header).toBe(expectedHeader)
    expect(checksum).toBe(expectedChecksum)
  })
})

describe("cPay Checksum — Spec Example 2 (16 params)", () => {
  const params = [
    { name: "PaymentOKURL", value: "www.OKUrl.com.mk" },
    { name: "PaymentFailURL", value: "www.FailUrl.com.mk" },
    { name: "AmountToPay", value: "100" },
    { name: "AmountCurrency", value: "MKD" },
    { name: "PayToMerchant", value: "1234567890" },
    { name: "Details1", value: "Detali 1" },
    { name: "Details2", value: "123" },
    { name: "MerchantName", value: "ImeNaTrgovecot" },
    { name: "FirstName", value: "Petar" },
    { name: "LastName", value: "Petrevski" },
    { name: "Telephone", value: "021234567" },
    { name: "Email", value: "petarp@gmail.com" },
    { name: "City", value: "Skopje" },
    { name: "Country", value: "Makedonija" },
    { name: "OriginalAmount", value: "10" },
    { name: "OriginalCurrency", value: "EUR" },
  ]
  const checksumKey = "TEST_PASS"

  const expectedHeader =
    "16PaymentOKURL,PaymentFailURL,AmountToPay,AmountCurrency,PayToMerchant,Details1,Details2,MerchantName,FirstName,LastName,Telephone,Email,City,Country,OriginalAmount,OriginalCurrency,016018003003010008003014005009009016006010002003"

  const expectedChecksum = "C05F5C9C22AB31E6C782B8B0D2F6E2AE"

  test("buildChecksumHeader produces correct header", () => {
    expect(buildChecksumHeader(params)).toBe(expectedHeader)
  })

  test("generateChecksum produces correct MD5 hash", () => {
    const { header, checksum } = generateChecksum(params, checksumKey)
    expect(header).toBe(expectedHeader)
    expect(checksum).toBe(expectedChecksum)
  })
})

describe("cPay ReturnCheckSum — Spec Example (17 params, swapped first two)", () => {
  // In the return, first two params are swapped and cPayPaymentRef is added
  const returnChecksumHeader =
    "17PaymentFailURL,PaymentOKURL,AmountToPay,AmountCurrency,PayToMerchant,Details1,Details2,MerchantName,FirstName,LastName,Telephone,Email,City,Country,OriginalAmount,OriginalCurrency,cPayPaymentRef,018016003003010008003014005009009016006010002003006"

  const responseParams: Record<string, string> = {
    PaymentOKURL: "www.OKUrl.com.mk",
    PaymentFailURL: "www.FailUrl.com.mk",
    AmountToPay: "100",
    AmountCurrency: "MKD",
    PayToMerchant: "1234567890",
    Details1: "Detali 1",
    Details2: "123",
    MerchantName: "ImeNaTrgovecot",
    FirstName: "Petar",
    LastName: "Petrevski",
    Telephone: "021234567",
    Email: "petarp@gmail.com",
    City: "Skopje",
    Country: "Makedonija",
    OriginalAmount: "10",
    OriginalCurrency: "EUR",
    cPayPaymentRef: "123456",
  }

  const expectedReturnChecksum = "E3B667B51E102641D084C7BBABAEB985"
  const checksumKey = "TEST_PASS"

  test("validateReturnChecksum returns valid for correct checksum", () => {
    const result = validateReturnChecksum(
      responseParams,
      returnChecksumHeader,
      expectedReturnChecksum,
      checksumKey
    )
    expect(result.valid).toBe(true)
    expect(result.error).toBeUndefined()
  })

  test("validateReturnChecksum returns invalid for tampered amount", () => {
    const tampered = { ...responseParams, AmountToPay: "999" }
    const result = validateReturnChecksum(
      tampered,
      returnChecksumHeader,
      expectedReturnChecksum,
      checksumKey
    )
    expect(result.valid).toBe(false)
  })

  test("validateReturnChecksum returns invalid for wrong checksum", () => {
    const result = validateReturnChecksum(
      responseParams,
      returnChecksumHeader,
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0",
      checksumKey
    )
    expect(result.valid).toBe(false)
  })

  test("validateReturnChecksum returns invalid for wrong key", () => {
    const result = validateReturnChecksum(
      responseParams,
      returnChecksumHeader,
      expectedReturnChecksum,
      "WRONG_KEY"
    )
    expect(result.valid).toBe(false)
  })

  test("accepts a new parameter that cPay adds, when it is signed and present", () => {
    // The specification lets cPay add parameters to the return checksum.
    const signed = [
      ...Object.entries(responseParams)
        .filter(([name]) => !name.startsWith("ReturnCheckSum"))
        .map(([name, value]) => ({ name, value: value as string })),
      { name: "NewCpayField", value: "abc" },
    ]
    const { header, checksum } = generateChecksum(signed, checksumKey)
    const result = validateReturnChecksum(
      { ...responseParams, NewCpayField: "abc" },
      header,
      checksum,
      checksumKey
    )
    expect(result).toEqual({ valid: true })
  })

  test("rejects a declared parameter that is absent from the body", () => {
    const badHeader =
      "09PaymentFailURL,PaymentOKURL,AmountToPay,AmountCurrency,PayToMerchant,Details1,Details2,MerchantName,BogusField,018016003003010008003014000"
    const result = validateReturnChecksum(
      responseParams,
      badHeader,
      expectedReturnChecksum,
      checksumKey
    )
    expect(result.valid).toBe(false)
    expect(result.error).toMatch(/BogusField/)
  })

  test("a mismatch error does not reveal the correct checksum", () => {
    const result = validateReturnChecksum(responseParams, returnChecksumHeader, "0".repeat(32), checksumKey)
    expect(result.valid).toBe(false)
    expect(result.error).not.toContain(expectedReturnChecksum)
  })

  test("rejects when a required parameter is missing from the header", () => {
    // Header omits AmountToPay — all remaining params are allowlisted but
    // the required-set check must still reject.
    const badHeader =
      "07PaymentFailURL,PaymentOKURL,AmountCurrency,PayToMerchant,Details1,Details2,MerchantName,018016003010008003014"
    // Provide everything the header declares so earlier guards pass
    const paramsMinusAmount: Record<string, string> = {
      PaymentFailURL: "www.FailUrl.com.mk",
      PaymentOKURL: "www.OKUrl.com.mk",
      AmountCurrency: "MKD",
      PayToMerchant: "1234567890",
      Details1: "Detali 1",
      Details2: "123",
      MerchantName: "ImeNaTrgovecot",
    }
    const result = validateReturnChecksum(
      paramsMinusAmount,
      badHeader,
      expectedReturnChecksum,
      checksumKey
    )
    expect(result.valid).toBe(false)
    expect(result.error).toMatch(/missing required parameter/i)
    expect(result.error).toMatch(/AmountToPay/)
  })

  test("rejects when a declared parameter is missing from the response", () => {
    // Use the valid 17-param header but drop cPayPaymentRef from the
    // response. The hasOwnProperty check must reject.
    const { cPayPaymentRef, ...paramsMissingRef } = responseParams
    void cPayPaymentRef
    const result = validateReturnChecksum(
      paramsMissingRef,
      returnChecksumHeader,
      expectedReturnChecksum,
      checksumKey
    )
    expect(result.valid).toBe(false)
    expect(result.error).toMatch(/missing parameter declared in header/i)
    expect(result.error).toMatch(/cPayPaymentRef/)
  })

  test("still rejects on checksum mismatch after all guards pass", () => {
    // Allowlist OK, required set OK, response complete, lengths match,
    // but the checksum itself is wrong. Regression: the new guards must
    // not bypass the MD5 comparison.
    const result = validateReturnChecksum(
      responseParams,
      returnChecksumHeader,
      "00000000000000000000000000000000",
      checksumKey
    )
    expect(result.valid).toBe(false)
    expect(result.error).toMatch(/Checksum mismatch/i)
  })
})

describe("parseChecksumHeader", () => {
  test("parses 8-param header correctly", () => {
    const header =
      "08PaymentOKURL,PaymentFailURL,AmountToPay,AmountCurrency,PayToMerchant,Details1,Details2,MerchantName,025027005003010017011009"
    const result = parseChecksumHeader(header)

    expect(result.paramCount).toBe(8)
    expect(result.paramNames).toEqual([
      "PaymentOKURL",
      "PaymentFailURL",
      "AmountToPay",
      "AmountCurrency",
      "PayToMerchant",
      "Details1",
      "Details2",
      "MerchantName",
    ])
    expect(result.lengths).toEqual([25, 27, 5, 3, 10, 17, 11, 9])
  })

  test("parses 17-param return header correctly", () => {
    const header =
      "17PaymentFailURL,PaymentOKURL,AmountToPay,AmountCurrency,PayToMerchant,Details1,Details2,MerchantName,FirstName,LastName,Telephone,Email,City,Country,OriginalAmount,OriginalCurrency,cPayPaymentRef,018016003003010008003014005009009016006010002003006"
    const result = parseChecksumHeader(header)

    expect(result.paramCount).toBe(17)
    // First two are swapped compared to request
    expect(result.paramNames[0]).toBe("PaymentFailURL")
    expect(result.paramNames[1]).toBe("PaymentOKURL")
    // Last param is cPayPaymentRef (added in return)
    expect(result.paramNames[16]).toBe("cPayPaymentRef")
    expect(result.lengths[16]).toBe(6) // "123456".length
  })

  test("throws on invalid header", () => {
    expect(() => parseChecksumHeader("XX")).toThrow()
  })
})

describe("md5Hash", () => {
  test("produces uppercase 32-char hex", () => {
    const hash = md5Hash("test")
    expect(hash).toHaveLength(32)
    expect(hash).toMatch(/^[0-9A-F]{32}$/)
  })
})

describe("SHA256 (specification v3.5)", () => {
  // Appendix A example, verbatim. The example input string has "Invoice1000"
  // (11 characters) under a header that declares 012, so the document is
  // inconsistent with itself. We test the hash on the literal input string.
  const literalInput =
    "18AmountToPay,PayToMerchant,MerchantName,AmountCurrency,Details1,Details2,PaymentOKURL,PaymentFailURL,FirstName,LastName,Address,City,Zip,Country,Telephone,Email,OriginalAmount,OriginalCurrency,004010008003012009024026005008015006004003014019003003" +
    "13001000000047MKPAYMK1MKDInvoice1000123456789http://merchantOKurl.comhttp://merchantFailurl.comDejanPavlovicOrce Nikolov 71Skopje1000807+389 2 125 495filmfest@mol.com.mk150EUR"

  test("matches the Appendix A checksum", () => {
    expect(computeChecksum(literalInput, "TEST_PASS", "sha256")).toBe(
      "aa535a028a74cb1b86429cdeb221f1b1d8955eedcb8ddc56ee030c4d40fbeb4e"
    )
  })

  const signed = [
    { name: "PaymentFailURL", value: "https://shop/fail" },
    { name: "PaymentOKURL", value: "https://shop/ok" },
    { name: "AmountToPay", value: "41000" },
    { name: "AmountCurrency", value: "MKD" },
    { name: "PayToMerchant", value: "1000000003" },
    { name: "Details1", value: "Online purchase" },
    { name: "Details2", value: "Ab12Cd34Ef" },
    { name: "MerchantName", value: "Shop" },
    { name: "cPayPaymentRef", value: "123456" },
  ]
  const body = Object.fromEntries(signed.map((p) => [p.name, p.value]))

  test("generate and validate agree", () => {
    const { header, checksum } = generateChecksum(signed, "KEY", "sha256")
    expect(checksum).toMatch(/^[0-9a-f]{64}$/)
    expect(validateReturnChecksum(body, header, checksum, "KEY", "sha256")).toEqual({ valid: true })
    expect(validateReturnChecksum(body, header, checksum.toUpperCase(), "KEY", "sha256").valid).toBe(true)
    expect(validateReturnChecksum(body, header, checksum, "OTHER", "sha256").valid).toBe(false)
    expect(validateReturnChecksum({ ...body, AmountToPay: "10000" }, header, checksum, "KEY", "sha256").valid).toBe(false)
  })

  test("an algorithm mismatch gives a configuration error", () => {
    const { header, checksum } = generateChecksum(signed, "KEY", "sha256")
    const result = validateReturnChecksum(body, header, checksum, "KEY", "md5")
    expect(result.valid).toBe(false)
    expect(result.error).toMatch(/algorithm/)
  })

  test("parseChecksumAlgorithm", () => {
    expect(parseChecksumAlgorithm(undefined)).toBe("md5")
    expect(parseChecksumAlgorithm("SHA256")).toBe("sha256")
    expect(() => parseChecksumAlgorithm("sha1")).toThrow()
  })
})
