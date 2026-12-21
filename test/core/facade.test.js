import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { facade, matchPayer } from "../../src/core/facade.js"
import { clearConfigCache } from "../../src/core/config.js"

let tmpConfigPath
let origCbeToken
let origCbeAccount

test.before(() => {
  tmpConfigPath = path.join(os.tmpdir(), `bergd-facade-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(tmpConfigPath, JSON.stringify({ providers: { telebirr: {}, cbe: {} }, callerTokens: [] }))
  process.env.BERGD_CONFIG_PATH = tmpConfigPath
  clearConfigCache()

  origCbeToken = facade.cbe.token
  origCbeAccount = facade.cbe.accountNumber
  facade.syncClients()
})

test.after(() => {
  facade.cbe.setToken(origCbeToken)
  facade.cbe.accountNumber = origCbeAccount
  facade.syncClients()

  try {
    if (tmpConfigPath && fs.existsSync(tmpConfigPath)) fs.unlinkSync(tmpConfigPath)
  } catch {}
  delete process.env.BERGD_CONFIG_PATH
  clearConfigCache()
})

test("facade: resolveProvider priority and smart recipient detection", () => {
  // 1. Explicit Header
  assert.equal(facade.resolveProvider({ header: "cbe" }), "cbe")
  assert.equal(facade.resolveProvider({ header: "telebirr" }), "telebirr")

  // 2. Query param
  assert.equal(facade.resolveProvider({ query: "cbe" }), "cbe")
  assert.equal(facade.resolveProvider({ query: "telebirr" }), "telebirr")

  // 3. Body param
  assert.equal(facade.resolveProvider({ body: { provider: "cbe" } }), "cbe")

  // 4. Smart transaction reference detection
  assert.equal(facade.resolveProvider({ body: { txnId: "FT12345678" } }), "cbe")
  assert.equal(facade.resolveProvider({ body: { txnId: "ET99887766" } }), "cbe")
  assert.equal(facade.resolveProvider({ body: { txnId: "HS012345678" } }), "telebirr")

  // 5. Smart recipient detection: 13-digit CBE account
  assert.equal(facade.resolveProvider({ body: { to: "1000123456789" } }), "cbe")
  assert.equal(facade.resolveProvider({ body: { toAccount: "1000987654321" } }), "cbe")
  assert.equal(facade.resolveProvider({ body: { accountNo: "1000987654321" } }), "cbe")

  // 5. Smart recipient detection: Ethiopian mobile phone
  assert.equal(facade.resolveProvider({ body: { to: "0911223344" } }), "telebirr")
  assert.equal(facade.resolveProvider({ body: { to: "0711223344" } }), "telebirr")
  assert.equal(facade.resolveProvider({ body: { to: "+251911223344" } }), "telebirr")

  // 6. Default provider fallback
  assert.equal(facade.resolveProvider({}), "telebirr")
})

test("facade: unified balance query for CBE", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        status: "SUCCESS",
        accounts: [
          { accountNumber: "1000123456789", accountType: "SAVING", availableBalance: 25000.0, currency: "ETB" },
        ],
      }),
      { status: 200 },
    )

  try {
    const res = await facade.getBalance({ provider: "cbe" })
    assert.equal(res.provider, "cbe")
    assert.equal(res.totalBalance, 25000.0)
    assert.ok(Array.isArray(res.accounts))
    assert.equal(res.accounts.length, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: unified balance query for CBE handles raw array and { data: [...] } payloads", async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify([
          { accountNumber: "1000555666777", accountType: "SAVING", balance: "1,450.25", currency: "ETB" },
        ]),
        { status: 200 },
      )
    const fromArray = await facade.getBalance({ provider: "cbe" })
    assert.equal(fromArray.accounts[0].accountId, "1000555666777")
    assert.equal(fromArray.totalBalance, 1450.25)
    assert.equal(fromArray.availableBalance, 1450.25)
    assert.equal(fromArray.accounts.length, 1)

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          status: "SUCCESS",
          data: [
            { accountNumber: "1000555666777", currentBalance: 3200.5, availableBalance: 3000.0, currency: "ETB" },
          ],
        }),
        { status: 200 },
      )
    const fromData = await facade.getBalance({ provider: "cbe" })
    assert.equal(fromData.totalBalance, 3200.5)
    assert.equal(fromData.availableBalance, 3000.0)
    assert.equal(fromData.accounts.length, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: quote recipient with smart auto-routing to CBE", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        status: "SUCCESS",
        accountHolderName: "Tigist Haile",
        accountCategory: "SAVING",
      }),
      { status: 200 },
    )

  try {
    const quote = await facade.quoteRecipient({ to: "1000987654321", amount: "250.00" })
    assert.equal(quote.provider, "cbe")
    assert.equal(quote.recipientName, "Tigist Haile")
    assert.equal(quote.amount, "250.00")
    assert.equal(quote.currency, "ETB")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: send money with smart auto-routing to CBE", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        status: "SUCCESS",
        transactionId: "FT99887766",
        amount: 150.0,
        currency: "ETB",
      }),
      { status: 200 },
    )

  try {
    const tx = await facade.sendMoney({
      to: "1000987654321",
      amount: "150.00",
      note: "Lunch",
    })
    assert.equal(tx.provider, "cbe")
    assert.equal(tx.txnId, "FT99887766")
    assert.equal(tx.status, "completed")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: quote recipient for Telebirr correctly parses feeAmount and prepayId", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        responseCode: "SYS00000",
        responseDesc: "Operation success.",
        oppositeName: "Abebe Kebede",
        feeAmount: "1.00",
        actualAmount: "2.00",
        prepayId: "074a4316529638a43457f768059326fe13c0000",
        needShowOd: false,
        openODMsg: "Sorry, your telebirr balance is insufficient, do you want to activate telebirr endekise service?",
      }),
      { status: 200 },
    )

  try {
    const quote = await facade.quoteRecipient({ to: "0912345678", amount: "1.00", provider: "telebirr" })
    assert.equal(quote.provider, "telebirr")
    assert.equal(quote.recipientName, "Abebe Kebede")
    assert.equal(quote.amount, "1.00")
    assert.equal(quote.fee, "1.00")
    assert.equal(quote.total, "2.00")
    assert.equal(quote.prepayId, "074a4316529638a43457f768059326fe13c0000")
    assert.equal(quote.currency, "ETB")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: quote recipient for Telebirr handles zero fee without error", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        responseCode: "SYS00000",
        responseDesc: "Operation success.",
        oppositeName: "Abebe Kebede",
        feeAmount: "0.00",
        actualAmount: "1.00",
        prepayId: "074a4316529638a43457f768059326fe13c0000",
        needShowOd: false,
      }),
      { status: 200 },
    )

  try {
    const quote = await facade.quoteRecipient({ to: "0912345678", amount: "1", provider: "telebirr" })
    assert.equal(quote.provider, "telebirr")
    assert.equal(quote.recipientName, "Abebe Kebede")
    assert.equal(quote.amount, "1.00")
    assert.equal(quote.fee, "0.00")
    assert.equal(quote.total, "1.00")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: send money for Telebirr automatically runs pre-check and executes transfer", async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, opts) => {
    const urlStr = String(url)
    calls.push({ url: urlStr, body: JSON.parse(opts.body || "{}") })
    if (urlStr.includes("preP2PTransfer")) {
      return new Response(
        JSON.stringify({
          responseCode: "SYS00000",
          responseDesc: "Operation success.",
          oppositeName: "Abebe Kebede",
          feeAmount: "1.00",
          prepayId: "pre-test-9988",
        }),
        { status: 200 },
      )
    }
    if (urlStr.includes("p2pTransfer")) {
      return new Response(
        JSON.stringify({
          responseCode: "0",
          responseDesc: "Transaction successful",
          transactionCredentialCode: "CR99118822",
          prepayId: "pre-test-9988",
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ responseCode: "0" }), { status: 200 })
  }

  try {
    const tx = await facade.sendMoney({
      to: "0912345678",
      amount: "1.00",
      pin: "1234",
      provider: "telebirr",
    })
    assert.equal(tx.provider, "telebirr")
    assert.equal(tx.txnId, "CR99118822")
    assert.equal(tx.orderRef, "pre-test-9988")
    assert.equal(tx.amount, "1.00")
    assert.equal(tx.fee, "1.00")
    assert.equal(tx.status, "completed")
    assert.equal(calls.length, 2)
    assert.ok(calls[0].url.includes("preP2PTransfer"))
    assert.ok(calls[1].url.includes("p2pTransfer"))
    assert.equal(calls[1].body.prepayId, "pre-test-9988")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: verify payment by receipt (CBE and Telebirr)", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("transaction-detail")) {
      return new Response(
        JSON.stringify({
          status: "SUCCESS",
          transactionId: "FT99881122",
          amount: 500.0,
          payer: "Abebe Kebede",
          payee: "Tigist Haile",
          verified: true,
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 })
  }

  try {
    const res = await facade.verifyPaymentByReceipt({ txnId: "FT99881122", amount: "500.00" })
    assert.equal(res.method, "receipt")
    assert.equal(res.provider, "cbe")
    assert.equal(res.verified, true)
    assert.equal(res.amount, "500.00")
    assert.equal(res.amountMatch, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: receive money multi-method dispatcher", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("transaction-detail")) {
      return new Response(
        JSON.stringify({
          status: "SUCCESS",
          transactionId: "FT11223344",
          amount: 250.0,
          verified: true,
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 })
  }

  try {
    // 1. Receipt verification method
    const r1 = await facade.receiveMoney({ method: "receipt", txnId: "FT11223344", amount: "250.00" })
    assert.equal(r1.method, "receipt")
    assert.equal(r1.verified, true)
    assert.equal(r1.amount, "250.00")

    // 2. History scan verification method
    const r2 = await facade.receiveMoney({ method: "history", amount: "250.00", from: "1000123456789", provider: "cbe" })
    assert.equal(r2.method, "history")
    assert.equal(r2.verified, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: getBanks returns supported Ethiopian banks", async () => {
  const cbeBanks = await facade.getBanks({ provider: "cbe" })
  assert.ok(Array.isArray(cbeBanks))
  assert.ok(cbeBanks.length > 5)
  assert.ok(cbeBanks.some((b) => b.code === "AWASH"))

  const tbBanks = await facade.getBanks({ provider: "telebirr" })
  assert.ok(Array.isArray(tbBanks))
  assert.ok(tbBanks.length > 5)
  assert.ok(tbBanks.some((b) => b.name.includes("Commercial Bank of Ethiopia") || b.code === "CBE" || b.shortCode === "0003"))
  facade.telebirr._bankListCache?.clear()
})

test("facade: quote recipient with Telebirr EthSwitch bank transfer", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const urlStr = String(url)
    if (urlStr.includes("getBankHolderName")) {
      return new Response(JSON.stringify({ accountHolderName: "Kassahun Desta" }), { status: 200 })
    }
    if (urlStr.includes("preTransferToBank")) {
      return new Response(
        JSON.stringify({
          responseCode: "SYS00000",
          prepayId: "pre-bank-999",
          feeAmount: "5.00",
          actualAmount: "105.00",
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ responseCode: "0" }), { status: 200 })
  }

  try {
    const quote = await facade.quoteRecipient({
      to: "1000123456789",
      amount: "100.00",
      bankCode: "CBE",
      provider: "telebirr",
    })
    assert.equal(quote.provider, "telebirr")
    assert.equal(quote.recipientName, "Kassahun Desta")
    assert.equal(quote.category, "EXTERNAL_BANK")
    assert.equal(quote.amount, "100.00")
    assert.equal(quote.fee, "5.00")
    assert.equal(quote.total, "105.00")
    assert.equal(quote.bankCode, "0003")
    assert.equal(quote.transferType, "EXTERNAL_BANK")
    assert.equal(quote.prepayId, "pre-bank-999")
    assert.equal(quote.upstream, undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: send money with Telebirr EthSwitch bank transfer", async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, opts) => {
    const urlStr = String(url)
    const b = JSON.parse(opts.body || "{}")
    calls.push({ url: urlStr, body: b })
    if (urlStr.includes("getBankHolderName")) {
      return new Response(JSON.stringify({ accountHolderName: "Kassahun Desta" }), { status: 200 })
    }
    if (urlStr.includes("preTransferToBank")) {
      return new Response(
        JSON.stringify({
          responseCode: "SYS00000",
          prepayId: "pre-bank-999",
          feeAmount: "5.00",
          actualAmount: "105.00",
        }),
        { status: 200 },
      )
    }
    if (urlStr.includes("transferToBank")) {
      return new Response(
        JSON.stringify({
          responseCode: "0",
          transactionCredentialCode: "CR_ETH_9988",
          prepayId: "pre-bank-999",
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ responseCode: "0" }), { status: 200 })
  }

  try {
    const tx = await facade.sendMoney({
      to: "1000123456789",
      amount: "100.00",
      bankCode: "CBE",
      pin: "1234",
      provider: "telebirr",
    })
    assert.equal(tx.provider, "telebirr")
    assert.equal(tx.txnId, "CR_ETH_9988")
    assert.equal(tx.amount, "100.00")
    assert.equal(tx.fee, "5.00")
    assert.equal(tx.total, "105.00")
    assert.equal(tx.bank, "0003")
    assert.equal(tx.transferType, "EXTERNAL_BANK")
    assert.equal(tx.status, "completed")
    assert.ok(tx.timestamp)
    assert.equal(tx.upstream, undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: quote recipient throws on invalid amount", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ status: "SUCCESS", accountHolderName: "Tigist" }), { status: 200 })
  try {
    await assert.rejects(
      async () => facade.quoteRecipient({ to: "1000987654321", amount: "-10" }),
      { code: "INVALID_AMOUNT" }
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("facade: verifyPaymentByReceipt handles empty tradeDetails and amount mismatch", async () => {
  const originalQuery = facade.telebirr.queryTransDetails
  const originalHistory = facade.telebirr.queryTransList

  // 1. Telebirr returns empty tradeDetails: [] with SYS00000
  facade.telebirr.queryTransDetails = async () => ({
    tradeDetails: [],
    responseCode: "SYS00000",
    responseDesc: "Operation success.",
  })
  facade.telebirr.queryTransList = async () => []

  try {
    const res = await facade.verifyPaymentByReceipt({
      txnId: "TX12345678",
      amount: "2500.00",
      provider: "telebirr",
    })
    assert.equal(res.method, "receipt")
    assert.equal(res.provider, "telebirr")
    assert.equal(res.amount, null)
    assert.equal(res.expectedAmount, "2500.00")
    assert.equal(res.amountMatch, false)
    assert.equal(res.verified, false)

    // 2. Telebirr returns tradeDetails with matching amount
    facade.telebirr.queryTransDetails = async () => ({
      responseCode: "SYS00000",
      tradeDetails: [
        { fieldName: "Amount", fieldValue: "2,500.00 ETB" },
        { fieldName: "Payer", fieldValue: "251911223344" },
        { fieldName: "Transaction No.", fieldValue: "TX12345678" },
      ],
    })

    const resMatch = await facade.verifyPaymentByReceipt({
      txnId: "TX12345678",
      amount: "2500.00",
      provider: "telebirr",
    })
    assert.equal(resMatch.amount, "2500.00")
    assert.equal(resMatch.expectedAmount, "2500.00")
    assert.equal(resMatch.amountMatch, true)
    assert.equal(resMatch.verified, true)
    assert.equal(resMatch.payer, "251911223344")

    // 3. Telebirr returns tradeDetails with mismatched amount
    const resMismatch = await facade.verifyPaymentByReceipt({
      txnId: "TX12345678",
      amount: "1000.00",
      provider: "telebirr",
    })
    assert.equal(resMismatch.amount, "2500.00")
    assert.equal(resMismatch.expectedAmount, "1000.00")
    assert.equal(resMismatch.amountMatch, false)
    assert.equal(resMismatch.verified, false)

    // 4. Fallback: queryTransDetails empty, but found in queryTransList history
    facade.telebirr.queryTransDetails = async () => ({
      tradeDetails: [],
      responseCode: "SYS00000",
    })
    facade.telebirr.queryTransList = async () => [
      {
        orderId: "TX12345678",
        amount: "+2500.00",
        counterparty: "251933445566",
        timestamp: Date.now(),
      },
    ]

    const resFallback = await facade.verifyPaymentByReceipt({
      txnId: "TX12345678",
      amount: "2500.00",
      provider: "telebirr",
    })
    assert.equal(resFallback.amount, "2500.00")
    assert.equal(resFallback.amountMatch, true)
    assert.equal(resFallback.verified, true)
    assert.equal(resFallback.payer, "251933445566")
  } finally {
    facade.telebirr.queryTransDetails = originalQuery
    facade.telebirr.queryTransList = originalHistory
  }
})

test("facade: matchPayer and payerName verification on receipts", async () => {
  // 1. matchPayer unit checks
  assert.equal(matchPayer("25191234**** Abebe Kebede", "Abebe"), true)
  assert.equal(matchPayer("25191234**** Abebe Kebede", "abebe"), true)
  assert.equal(matchPayer("25191234**** Abebe Kebede", "0912345678"), true)
  assert.equal(matchPayer("25191234**** Abebe Kebede", "+251912345678"), true)
  assert.equal(matchPayer("25191234**** Abebe Kebede", "Chala"), false)
  assert.equal(matchPayer("25191234**** Abebe Kebede", "0911223344"), false)
  assert.equal(matchPayer("Tigist Haile", "Tigist"), true)
  assert.equal(matchPayer("Tigist Haile", "Haile"), true)
  assert.equal(matchPayer("Tigist Haile", "Chala"), false)

  // 2. Receipt verification with payer matching
  const originalQuery = facade.telebirr.queryTransDetails
  facade.telebirr.queryTransDetails = async () => ({
    responseCode: "SYS00000",
    state: "success",
    amount: "500.00",
    displayItems: [
      { key: "TransactionFrom", label: "Transaction From:", value: "25191234**** Abebe Kebede" },
      { key: "TransactionTo", label: "Transaction To:", value: "25192222**** Tigist Haile" },
      { key: "TransactionNumber", label: "Transaction Number:", value: "TX12345678" },
    ],
  })

  try {
    // Matched amount AND matched payer name
    const resSuccess = await facade.verifyPaymentByReceipt({
      txnId: "TX12345678",
      amount: "500.00",
      payer: "Abebe",
      provider: "telebirr",
    })
    assert.equal(resSuccess.verified, true)
    assert.equal(resSuccess.amountMatch, true)
    assert.equal(resSuccess.payerMatch, true)
    assert.equal(resSuccess.payer, "25191234**** Abebe Kebede")
    assert.equal(resSuccess.expectedPayer, "Abebe")

    // Matched amount BUT mismatched payer name
    const resMismatchedPayer = await facade.verifyPaymentByReceipt({
      txnId: "TX12345678",
      amount: "500.00",
      payer: "Chala",
      provider: "telebirr",
    })
    assert.equal(resMismatchedPayer.verified, false)
    assert.equal(resMismatchedPayer.amountMatch, true)
    assert.equal(resMismatchedPayer.payerMatch, false)
    assert.equal(resMismatchedPayer.expectedPayer, "Chala")

    // Matched amount with phone number of payer
    const resPhonePayer = await facade.verifyPaymentByReceipt({
      txnId: "TX12345678",
      amount: "500.00",
      payer: "0912345678",
      provider: "telebirr",
    })
    assert.equal(resPhonePayer.verified, true)
    assert.equal(resPhonePayer.payerMatch, true)

    // Matched amount, matched payer, AND matched receiver destination
    const resPayeeSuccess = await facade.verifyPaymentByReceipt({
      txnId: "TX12345678",
      amount: "500.00",
      payer: "Abebe",
      to: "Tigist",
      provider: "telebirr",
    })
    assert.equal(resPayeeSuccess.verified, true)
    assert.equal(resPayeeSuccess.payeeMatch, true)
    assert.equal(resPayeeSuccess.payee, "25192222**** Tigist Haile")

    // Matched amount and payer, BUT mismatched destination receiver
    const resPayeeMismatch = await facade.verifyPaymentByReceipt({
      txnId: "TX12345678",
      amount: "500.00",
      payer: "Abebe",
      to: "0911555666",
      provider: "telebirr",
    })
    assert.equal(resPayeeMismatch.verified, false)
    assert.equal(resPayeeMismatch.payeeMatch, false)
    assert.equal(resPayeeMismatch.expectedPayee, "0911555666")
  } finally {
    facade.telebirr.queryTransDetails = originalQuery
  }
})

test("facade: verifyPaymentByReceipt rejects negative amount and matches array fields in fallback", async () => {
  await assert.rejects(
    () => facade.verifyPaymentByReceipt({ txnId: "TX12345678", amount: "-50", provider: "telebirr" }),
    { code: "INVALID_AMOUNT" },
  )

  const originalQuery = facade.telebirr.queryTransDetails
  const originalHistory = facade.telebirr.queryTransList
  facade.telebirr.queryTransDetails = async () => ({ tradeDetails: [], responseCode: "SYS00000" })
  facade.telebirr.queryTransList = async () => [
    {
      orderId: "ORDER-OTHER",
      title: "Received Money",
      content: "",
      amount: "+125.00",
      counterparty: "251911223344",
      timestamp: Date.now(),
      fields: [{ key: "Transaction Number", value: "TXARRAY9988" }],
    },
  ]
  try {
    const res = await facade.verifyPaymentByReceipt({
      txnId: "TXARRAY9988",
      amount: "125.00",
      provider: "telebirr",
    })
    assert.equal(res.verified, true)
    assert.equal(res.amount, "125.00")
  } finally {
    facade.telebirr.queryTransDetails = originalQuery
    facade.telebirr.queryTransList = originalHistory
  }
})

test("facade: CBE receipt verification handles mbreciept links, ReceiptResult fields, and masked accounts", async () => {
  assert.equal(facade.resolveProvider({ body: { txnId: "v2-hfHCxTestToken1234" } }), "cbe")
  assert.equal(facade.resolveProvider({ body: { txnId: "https://mbreciept.cbe.com.et/v2-hfHCxTestToken1234" } }), "cbe")
  assert.equal(matchPayer("Tigist Haile 1*********777", "1000555666777"), true)
  assert.equal(matchPayer("Tigist Haile 1000*****6777", "1000555666777"), true)
  assert.equal(matchPayer("Other Person 2*********777", "1000555666777"), false)
  assert.equal(matchPayer("Other Person 1000*****9999", "1000555666777"), false)

  const originalFetch = globalThis.fetch
  const seenUrls = []
  globalThis.fetch = async (url) => {
    seenUrls.push(String(url))
    return new Response(
      JSON.stringify({
        id: "FT2635500001",
        status: "COMPLETED",
        debitAccountHolder: "Abebe Kebede",
        debitAccountNo: "1*********111",
        creditAccountHolder: "Tigist Haile",
        creditAccountNo: "1*********777",
        amountCredited: "250.00 ETB",
        creditCurrency: "ETB",
        serviceChargeValue: "0.00",
        processingDate: "2026-12-21T20:15:00Z",
      }),
      { status: 200 },
    )
  }

  try {
    const res = await facade.verifyPaymentByReceipt({
      txnId: "https://mbreciept.cbe.com.et/v2-hfHCxTestReceipt",
      amount: "250.00",
      from: "Abebe",
      callerToken: {
        provider: "cbe",
        account: { provider: "cbe", accessToken: "cbe_test", accountNumber: "1000555666777" },
      },
    })
    assert.ok(seenUrls[0].endsWith("/v1/transactions/public/transaction-detail/v2-hfHCxTestReceipt"))
    assert.equal(res.provider, "cbe")
    assert.equal(res.verified, true)
    assert.equal(res.txnId, "FT2635500001")
    assert.equal(res.amount, "250.00")
    assert.equal(res.amountMatch, true)
    assert.equal(res.payerMatch, true)
    assert.equal(res.payeeMatch, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})
