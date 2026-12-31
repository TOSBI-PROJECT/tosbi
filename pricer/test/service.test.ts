import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Asset, BASE_FEE, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import worker from "../src/worker.ts";
import { BadRequest, makeQuote, Upstream, UNIT, type Deps, type Position } from "../src/service.ts";

const kp = Keypair.random();
const owner = Keypair.random().publicKey();
const POS = "9007199254740993"; // above 2^53, so a detour through Number would show
const position = (over: Partial<Position> = {}): Position => ({
  owner,
  asset: "XLM",
  direction: 0,
  size: 5_000n * UNIT,
  mark_price: 2_000_000n,
  status: 0,
  ...over,
});
const deps = (over: Partial<Deps> = {}): Deps => ({
  secret: kp.secret(),
  vault: "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
  perpdex: "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3",
  volTables: { XLM: { generated_at: new Date(0).toISOString(), buckets: { "3600": { down: 0.7, up: 0.7 }, "86400": { down: 1.0, up: 0.9 } } } },
  now: () => 1_000n,
  nonce: () => 7n,
  position: async () => position(),
  vaultState: async () => ({ capital: 500_000n * UNIT, reserved: 249_750n * UNIT, locked: 0n }),
  exposure: async (_a, dir) => (dir === "long" ? 99_750n * UNIT : 0n),
  depth: async () => 1_000_000_000,
  shock: async () => null,
  shockChecked: async () => true,
  ...over,
});
const req = { positionId: POS, amount: "1000", duration: 86_400, rangeBps: 2_500 };

test("quote reproduces spec §10.1 from the position's mark and on-chain exposure", async () => {
  const q = await makeQuote(req, deps());
  assert.equal(q.quote.trader, owner);
  assert.equal(q.quote.position_id, POS);
  assert.equal(q.quote.p_start, 2_000_000n);
  assert.equal(q.quote.p_end, 1_500_000n);
  assert.equal(q.quote.qty, 5_000n * UNIT);
  assert.equal(q.quote.max_payout, 250n * UNIT);
  assert.equal(q.quote.fee, 3n * UNIT);
  assert.equal(q.quote.expires_at, 1_030n);
  assert.equal(q.breakdown.utilization, 0.5);
  assert.equal(q.breakdown.concentration, 0.2);
  assert.ok(Math.abs(Number(q.quote.premium) / 1e7 - 25.64) < 0.01);
  assert.ok(kp.verify(Buffer.from(q.xdr, "base64"), Buffer.from(q.signature, "hex")));
});

test("a short position gets SHORT cover priced from σ_up", async () => {
  const q = await makeQuote(req, deps({ position: async () => position({ direction: 1 }) }));
  assert.equal(q.quote.direction, "short");
  assert.equal(q.quote.p_end, 2_500_000n);
  assert.equal(q.quote.vol_bps, 9_000);
});

test("locked capital is not counted as available", async () => {
  const q = await makeQuote(req, deps({ vaultState: async () => ({ capital: 600_000n * UNIT, reserved: 249_750n * UNIT, locked: 100_000n * UNIT }) }));
  assert.equal(q.breakdown.utilization, 0.5);
});

test("bad inputs are rejected with BadRequest", async () => {
  const bad = [
    { ...req, positionId: "nope" },
    { ...req, positionId: "ab".repeat(32) },
    { ...req, duration: 600 },
    { ...req, duration: "86400" },
    { ...req, rangeBps: 499 },
    { ...req, rangeBps: 5_001 },
    { ...req, amount: 1000 },
    { ...req, amount: "0" },
    { ...req, amount: "50000.0000001" },
    { ...req, amount: "1000.0000001" },
  ];
  for (const input of bad) await assert.rejects(makeQuote(input, deps()), BadRequest, JSON.stringify(input));
});

test("cover larger than the position, closed positions and unlisted assets are refused", async () => {
  await assert.rejects(makeQuote({ ...req, amount: "1000.01" }, deps()), BadRequest);
  await assert.rejects(makeQuote(req, deps({ position: async () => position({ status: 1 }) })), BadRequest);
  await assert.rejects(makeQuote(req, deps({ position: async () => position({ asset: "DOGE" }) })), BadRequest);
});

test("liquidity cap refuses cover once exposure passes κ × depth", async () => {
  // exposure 99,750 + new 250 = 100,000 → needs depth ≥ 200,000
  await makeQuote(req, deps({ depth: async () => 200_000 }));
  await assert.rejects(makeQuote(req, deps({ depth: async () => 199_999 })), /liquidity cap/);
});

test("vol shock pauses ≤ 1h covers and scales σ for longer ones", async () => {
  const shock = async () => ({ factor: 2.5, until: 1_900 });
  await assert.rejects(makeQuote({ ...req, duration: 3_600 }, deps({ shock })), Upstream);
  const q = await makeQuote(req, deps({ shock }));
  assert.equal(q.breakdown.sigma, 2.5);
  const expired = async () => ({ factor: 2.5, until: 999 });
  assert.equal((await makeQuote(req, deps({ shock: expired }))).breakdown.sigma, 1.0);
});

test("S-R6: the shock refusal names the asset and when short cover reopens", async () => {
  const shock = async () => ({ factor: 2.5, until: 1_900 });
  await assert.rejects(makeQuote({ ...req, duration: 3_600 }, deps({ shock })), (e: Error) => {
    assert.ok(e instanceof Upstream);
    assert.match(e.message, /XLM/);
    assert.ok(e.message.includes("1970-01-01T00:31:40.000Z"), e.message);
    return true;
  });
});

test("no quote is signed when the chain read fails", async () => {
  await assert.rejects(makeQuote(req, deps({ position: async () => { throw new Error("rpc"); } })), Upstream);
  await assert.rejects(makeQuote(req, deps({ vaultState: async () => { throw new Error("rpc"); } })), Upstream);
  await assert.rejects(makeQuote(req, deps({ exposure: async () => { throw new Error("rpc"); } })), Upstream);
});

test("the secret never appears in the response", async () => {
  const q = await makeQuote(req, deps());
  const body = JSON.stringify(q, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  assert.ok(!body.includes(kp.secret()));
});

test("M4: missing risk data refuses the quote", async () => {
  await assert.rejects(makeQuote(req, deps({ depth: async () => null })), /liquidity data unavailable/);
  await assert.rejects(makeQuote(req, deps({ shockChecked: async () => false })), /volatility check unavailable/);
  const volTables = { XLM: { generated_at: new Date(0).toISOString(), buckets: { "86400": { down: 0, up: 0.9 } } } };
  await assert.rejects(makeQuote(req, deps({ volTables })), BadRequest);
});

test("M4: an old or undated volatility table refuses the quote", async () => {
  const req = { positionId: "1", amount: "500", duration: 86_400, rangeBps: 2_500 };
  const buckets = { "86400": { down: 1, up: 0.9 } };
  for (const generated_at of [new Date(0).toISOString(), ""]) {
    const late = deps({ volTables: { XLM: { generated_at, buckets } }, now: () => 90_000n });
    await assert.rejects(makeQuote(req, late), /out of date/);
  }
});

const issuer = Keypair.random().publicKey();
const vault = StrKey.encodeContract(Buffer.alloc(32, 1));
const stranger = StrKey.encodeContract(Buffer.alloc(32, 9));
const env = (over: Record<string, unknown> = {}) => ({
  RPC_URL: "http://127.0.0.1:1",
  NETWORK_PASSPHRASE: Networks.TESTNET,
  VAULT_ID: vault,
  PERPDEX_ID: StrKey.encodeContract(Buffer.alloc(32, 3)),
  ASSET_CODE: "tUSDC",
  ASSET_ISSUER: issuer,
  KV: { get: async () => null, put: async () => {} },
  ...over,
}) as any;

const post = async (path: string, body: unknown, e = env()) => {
  const res = await worker.fetch(new Request(`http://demo${path}`, { method: "POST", body: JSON.stringify(body) }), e);
  return { status: res.status, body: (await res.json()) as { error?: string } };
};

const xdrOf = (...ops: any[]) => {
  const b = new TransactionBuilder(new Account(Keypair.random().publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET });
  for (const op of ops) b.addOperation(op);
  return b.setTimeout(60).build().toXDR();
};

test("M2: /api/submit relays nothing but this demo's own operations", async () => {
  const refused = [
    xdrOf(Operation.payment({ destination: issuer, asset: Asset.native(), amount: "1" })),
    xdrOf(new Contract(stranger).call("drain")),
    xdrOf(Operation.changeTrust({ asset: new Asset("OTHER", issuer) })),
  ];
  for (const xdr of refused) {
    assert.deepEqual(await post("/api/submit", { xdr }), { status: 400, body: { error: "transaction is not allowed here" } });
  }
  assert.equal((await post("/api/submit", { xdr: "not-xdr" })).status, 400);
  // Allowed ones get past the check and fail only on the unreachable RPC, without leaking why.
  for (const op of [new Contract(vault).call("state"), Operation.changeTrust({ asset: new Asset("tUSDC", issuer) })]) {
    assert.deepEqual(await post("/api/submit", { xdr: xdrOf(op) }), { status: 500, body: { error: "internal error" } });
  }
});

test("H6: there is no faucet outside throwaway networks", async () => {
  const res = await post("/api/faucet", { addr: issuer }, env({ NETWORK_PASSPHRASE: Networks.PUBLIC, PRICER: {} }));
  assert.deepEqual(res, { status: 400, body: { error: "no faucet on this network" } });
});

test("M2: a rate-limited caller is refused", async () => {
  const res = await post("/api/quote", {}, env({ LIMITER: { limit: async () => ({ success: false }) } }));
  assert.equal(res.status, 429);
});

test("M9: the pricer has no demo routes, and the demo environment passes everything else to it", async () => {
  for (const path of ["/api/faucet", "/api/tx"]) assert.equal((await post(path, {})).status, 404);
  const forwarded: string[] = [];
  const PRICER = { fetch: async (req: Request) => (forwarded.push(new URL(req.url).pathname), new Response("{}")) };
  for (const path of ["/api/quote", "/api/submit"]) await post(path, {}, env({ PRICER }));
  assert.deepEqual(forwarded, ["/api/quote", "/api/submit"]);
});

test("M6: the demo serves the page with its security headers", async () => {
  const ASSETS = { fetch: async () => new Response("<html>") };
  const res = await worker.fetch(new Request("http://demo/"), env({ PRICER: {}, ASSETS }));
  assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
});
