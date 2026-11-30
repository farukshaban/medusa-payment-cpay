/**
 * cPay CheckSum Specification Implementation
 *
 * Implements the checksum of the cPay Merchant Integration Specification,
 * Appendix A. Two algorithms are supported:
 *
 * - "md5" (specification v2.6.x, default):
 *     CheckSum = MD5(UTF-8(Header + Values + ChecksumAuthKey)), uppercase hex
 * - "sha256" (specification v3.x):
 *     CheckSum = HMAC-SHA256(key = ChecksumAuthKey, UTF-8(Header + Values)),
 *     lowercase hex. Verified against the Appendix A example of v3.5.
 *
 * Header format:
 *   NN + ParamName1,ParamName2,...ParamNameN, + LLL1 + LLL2 + ... + LLLN
 *   where NN = param count (2 digits), LLL = value length (3 digits each)
 */

import { createHash, createHmac, timingSafeEqual } from "crypto"

export type ChecksumAlgorithm = "md5" | "sha256"

/**
 * Read an algorithm name from configuration. Throws on an unknown value so
 * that a typo fails at startup and not on the first payment.
 */
export function parseChecksumAlgorithm(value?: string): ChecksumAlgorithm {
  const v = (value ?? "md5").toLowerCase()
  if (v === "md5" || v === "sha256") return v
  throw new Error(`cPay: unknown checksum algorithm "${value}" (use "md5" or "sha256")`)
}

export interface ChecksumParam {
  name: string
  value: string
}

/**
 * Build the checksum header string per cPay specification.
 *
 * Format: NNParamName1,ParamName2,...ParamNameN,LLL1LLL2...LLLN
 *
 * Important: character length (not byte length) is used for LLL fields.
 * The spec states: "the length of each character should be count 1"
 * meaning we count Unicode code points, not UTF-16 code units.
 */
export function buildChecksumHeader(params: ChecksumParam[]): string {
  const nn = String(params.length).padStart(2, "0")

  const names = params.map((p) => p.name).join(",") + ","

  const lengths = params
    .map((p) => {
      // Use Array.from to correctly count Unicode code points
      const charLength = Array.from(p.value).length
      return String(charLength).padStart(3, "0")
    })
    .join("")

  return nn + names + lengths
}

/**
 * Build the full input string for MD5 hashing.
 *
 * InputString = Header + Value1 + Value2 + ... + ValueN + checksumKey
 *
 * Note: the checksumKey is NEVER included in the header param count (NN)
 * or in any CheckSumHeader/ReturnCheckSumHeader fields.
 */
export function buildInputString(
  header: string,
  params: ChecksumParam[],
  checksumKey: string
): string {
  const values = params.map((p) => p.value).join("")
  return header + values + checksumKey
}

/**
 * Compute MD5 hash of a UTF-8 encoded string.
 * Returns uppercase 32-character hex string.
 */
export function md5Hash(input: string): string {
  return createHash("md5").update(input, "utf8").digest("hex").toUpperCase()
}

/**
 * Compute the checksum of `header + values` with the merchant key.
 */
export function computeChecksum(
  headerAndValues: string,
  checksumKey: string,
  algorithm: ChecksumAlgorithm = "md5"
): string {
  return algorithm === "sha256"
    ? createHmac("sha256", checksumKey).update(headerAndValues, "utf8").digest("hex")
    : md5Hash(headerAndValues + checksumKey)
}

/**
 * Generate the CheckSum and CheckSumHeader for a cPay payment request.
 *
 * @param params - Ordered array of {name, value} pairs (only non-empty values)
 * @param checksumKey - The merchant's checksum authentication key
 * @param algorithm - "md5" (default) or "sha256"
 *
 * @example
 * ```ts
 * const { header, checksum } = generateChecksum([
 *   { name: "PaymentOKURL", value: "https://bookstore/ok.html" },
 *   { name: "PaymentFailURL", value: "https://bookstore/fail.html" },
 *   { name: "AmountToPay", value: "12300" },
 *   { name: "AmountCurrency", value: "MKD" },
 *   { name: "PayToMerchant", value: "1000000003" },
 *   { name: "Details1", value: "purchase of books" },
 *   { name: "Details2", value: "Order 25467" },
 *   { name: "MerchantName", value: "Bookstore" },
 * ], "TEST_PASS")
 * // checksum === "34F2872495067872C7D11C4D0F6A3DE2"
 * ```
 */
export function generateChecksum(
  params: ChecksumParam[],
  checksumKey: string,
  algorithm: ChecksumAlgorithm = "md5"
): { header: string; checksum: string } {
  const header = buildChecksumHeader(params)
  const values = params.map((p) => p.value).join("")
  return { header, checksum: computeChecksum(header + values, checksumKey, algorithm) }
}

/**
 * Parse a cPay checksum header to extract parameter names and value lengths.
 *
 * Header format: NNParamName1,ParamName2,...ParamNameN,LLL1LLL2...LLLN
 *
 * @param header - The CheckSumHeader or ReturnCheckSumHeader string
 */
export function parseChecksumHeader(header: string): {
  paramCount: number
  paramNames: string[]
  lengths: number[]
} {
  const paramCount = parseInt(header.substring(0, 2), 10)

  if (isNaN(paramCount) || paramCount < 1) {
    throw new Error(`Invalid checksum header: cannot parse param count from "${header.substring(0, 2)}"`)
  }

  const rest = header.substring(2)

  // The last (paramCount * 3) chars are the length fields (LLL per param)
  const lengthsStr = rest.substring(rest.length - paramCount * 3)
  const namesStr = rest.substring(0, rest.length - paramCount * 3)

  // Parse comma-separated param names (trailing comma present)
  const paramNames = namesStr.split(",").filter((n) => n.length > 0)

  if (paramNames.length !== paramCount) {
    throw new Error(
      `Header declares ${paramCount} params but found ${paramNames.length} names`
    )
  }

  // Parse 3-digit length fields
  const lengths: number[] = []
  for (let i = 0; i < paramCount; i++) {
    lengths.push(parseInt(lengthsStr.substring(i * 3, i * 3 + 3), 10))
  }

  return { paramCount, paramNames, lengths }
}

/**
 * Validate a ReturnCheckSum received from cPay.
 *
 * This MUST be called on every cPay response (both PUSH notifications
 * and browser redirects) to prevent fraud.
 *
 * The ReturnCheckSum differs from the request CheckSum:
 * - The first two parameters in the header are swapped
 *   (PaymentFailURL, PaymentOKURL instead of PaymentOKURL, PaymentFailURL)
 * - cPayPaymentRef is added (if card data was submitted)
 *
 * @param responseParams - All parameters from the cPay response (key-value)
 * @param returnChecksumHeader - The ReturnCheckSumHeader from cPay
 * @param returnChecksum - The ReturnCheckSum from cPay
 * @param checksumKey - The merchant's checksum authentication key
 * @param algorithm - "md5" (default) or "sha256"
 * @returns Validation result with error details if invalid
 */
// Params that MUST be present for a ReturnCheckSum to be trusted. If cPay
// ever omits one of these, the response is unsigned for the fields we
// actually rely on for fraud detection — reject.
const REQUIRED_RETURN_PARAM_NAMES = [
  "AmountToPay",
  "AmountCurrency",
  "PayToMerchant",
  "MerchantName",
  "Details1",
  "Details2",
  "PaymentOKURL",
  "PaymentFailURL",
]

const CHECKSUM_LENGTH: Record<ChecksumAlgorithm, number> = { md5: 32, sha256: 64 }

export function validateReturnChecksum(
  responseParams: Record<string, string>,
  returnChecksumHeader: string,
  returnChecksum: string,
  checksumKey: string,
  algorithm: ChecksumAlgorithm = "md5"
): { valid: boolean; error?: string } {
  // Rejection conditions (in order): (1) checksum length does not fit the
  // configured algorithm, (2) required param missing from header,
  // (3) header-declared param missing from the response body,
  // (4) per-param length mismatch, (5) checksum mismatch.
  try {
    // A wrong algorithm setting makes every callback fail after the money is
    // taken. Name the cause, so it is not mistaken for a forged request.
    if (returnChecksum.length !== CHECKSUM_LENGTH[algorithm]) {
      return {
        valid: false,
        error: `ReturnCheckSum has ${returnChecksum.length} characters, but the configured algorithm "${algorithm}" gives ${CHECKSUM_LENGTH[algorithm]} — check the checksum algorithm setting`,
      }
    }

    const { paramNames, lengths } = parseChecksumHeader(returnChecksumHeader)

    // Every security-critical field must be signed.
    for (const required of REQUIRED_RETURN_PARAM_NAMES) {
      if (!paramNames.includes(required)) {
        return {
          valid: false,
          error: `ReturnCheckSumHeader missing required parameter: ${required}`,
        }
      }
    }

    // Every name declared in the header must exist verbatim in the response.
    // A missing value is never coerced to "". The specification lets cPay add
    // new parameters to the header, so unknown names are accepted when they
    // are present in the body: they are covered by the checksum like the rest.
    for (const name of paramNames) {
      if (!Object.prototype.hasOwnProperty.call(responseParams, name)) {
        return {
          valid: false,
          error: `Response missing parameter declared in header: ${name}`,
        }
      }
    }

    // Verify value lengths match header declaration (integrity check).
    for (let i = 0; i < paramNames.length; i++) {
      const actualLength = Array.from(responseParams[paramNames[i]]).length
      if (actualLength !== lengths[i]) {
        return {
          valid: false,
          error: `Length mismatch for ${paramNames[i]}: header declares ${lengths[i]}, actual is ${actualLength}`,
        }
      }
    }

    // Use cPay's header (not a rebuilt one), values in header order.
    const values = paramNames.map((name) => responseParams[name]).join("")
    const computed = computeChecksum(returnChecksumHeader + values, checksumKey, algorithm)

    // Lengths are equal here (checked above). Hex case differs between
    // algorithms, so compare case-insensitively.
    const equal = timingSafeEqual(
      Buffer.from(computed.toLowerCase()),
      Buffer.from(returnChecksum.toLowerCase())
    )
    if (!equal) {
      // The computed value is a valid signature for the supplied params — never return or log it.
      return { valid: false, error: "Checksum mismatch" }
    }

    return { valid: true }
  } catch (err) {
    return {
      valid: false,
      error: `Checksum validation error: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}
