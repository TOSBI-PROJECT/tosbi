import { Address, Asset, nativeToScVal, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import volTables from "../vol-bundle.json" with { type: "json" };
import { pay, PERPDEX_ERRORS, prepareInvoke, prepareTrust, read, Rejected, submit, invokeAs, type Net, readSettledEvents } from "./chain.ts";
import { BadRequest, makeQuote, parseUnits, randomNonce, Upstream, type Position, type Shock, type VolTable } from "./service.ts";
import { runKeeper, type KeptProtection } from "./keeper.ts";
import { recentCloses, realizedVol, depthUsd } from "./market.ts";
import { readDepth, readShock, readShockChecked, readVolTables, writeDepth, writeShock, writeShockChecked } from "./risk.ts";
import { eventCursor, insertCall, insertRun, listCalls, listRuns, listSettledEvents, parseLimit, pruneRuns, saveSettledEvents, watchStore, type DB } from "./keeper-log.ts";

export interface KV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>
}

interface Env {
  RPC_URL: string;
  NETWORK_PASSPHRASE: string;
  VAULT_ID: string;
  ASSET_CODE: string;
  ASSET_ISSUER: string;
  PRICER_SECRET: string;
  KV: KV;
  PERPDEX_ID: string;
  KEEPER_SECRET: string;
  DB: DB;
  LIMITER?: Limiter;
  // Bound only in the demo environment (see wrangler.jsonc).
  FAUCET_SECRET: string;
  PRICER?: { fetch(req: Request): Promise<Response> };
  ASSETS?: { fetch(req: Request): Promise<Response> };
}

interface Limiter {
  limit(o: { key: string }): Promise<{ success: boolean }>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)), {
    status,
    headers: { "content-type": "application/json" },
  });

const i128 = (amount: unknown) => nativeToScVal(parseUnits(amount), { type: "i128" });

function account(a: unknown): string {
  if (typeof a !== "string" || !StrKey.isValidEd25519PublicKey(a)) throw new BadRequest("expected a Stellar G... address");
  return a;
}
const addr = (a: unknown) => new Address(account(a)).toScVal();

function u64(id: unknown) {
  if (typeof id !== "string" || !/^\d{1,19}$/.test(id)) throw new BadRequest("id must be a non-negative integer");
  return nativeToScVal(BigInt(id), { type: "u64" });
}

async function balance(n: Net, token: string, who: string): Promise<bigint | null> {
  try {
    return (await read(n, token, "balance", [addr(who)])) as bigint;
  } catch {
    return null;
  }
}

/** The POST body as an object ({} for other methods), or the 429 to send instead. */
async function readBody(req: Request, limiter?: Limiter): Promise<Record<string, unknown> | Response> {
  if (req.method !== "POST") return {};
    const ip = req.headers.get("cf-connecting-ip") ?? "local";
    if (limiter && !(await limiter.limit({ key: ip })).success) {
      return json({ error: "too many requests; try again in a minute" }, 429);
    }
    const parsed: unknown = await req.json().catch(() => {
      throw new BadRequest("Invalid JSON body");
    });

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new BadRequest("JSON body must be an object");
    }
    return parsed as Record<string, unknown>;
}

function failure(e: unknown): Response {
  if (e instanceof Rejected) return json({ rejected: { name: e.name, needs: e.needs, detail: e.message.slice(0, 400) } });
  if (e instanceof BadRequest) return json({ error: e.message }, 400);
  if (e instanceof Upstream) return json({ error: e.message }, 503);
  const msg = (e as Error).message ?? String(e);
  console.error(`[api] ${msg}`);
  if (/Account not found/i.test(msg)) return json({ error: "this account does not exist on testnet yet; fund it with testnet XLM first" }, 400);
  return json({ error: "internal error" }, 500);
}

// Binance blocks Cloudflare egress, so it is the last resort.
const SPOT_SOURCES: [string, (j: any) => string][] = [
  ["https://api.coinbase.com/v2/prices/XLM-USD/spot", (j) => j.data.amount],
  ["https://api.kraken.com/0/public/Ticker?pair=XLMUSD", (j) => j.result.XXLMZUSD.c[0]],
  ["https://data-api.binance.vision/api/v3/ticker/price?symbol=XLMUSDT", (j) => j.price],
];
async function spot(): Promise<number> {
  const failures: string[] = [];
  for (const [url, pick] of SPOT_SOURCES) {
    try {
      const res = await fetch(url);
      const price = res.ok ? Number(pick(await res.json())) : NaN;
      if (price > 0) return price;
      failures.push(`${new URL(url).host} ${res.status}`);
    } catch (e) {
      failures.push(`${new URL(url).host} ${(e as Error).message}`);
    }
  }
  throw new Error(`no price source reachable (${failures.join(", ")})`);
}

async function getExposure(n: Net, vaultId: string, asset: string, direction: 0 | 1): Promise<unknown> {
  return read(n, vaultId, "exposure", [
    xdr.ScVal.scvSymbol(asset),
    xdr.ScVal.scvU32(direction)
  ]);
}

/** Relays only what this demo builds: calls to its own contracts and the tUSDC trustline. */
function assertRelayable(signed: string, env: Env, asset: Asset, token: string): void {
  let operations: any[];
  try {
    const tx = TransactionBuilder.fromXDR(signed, env.NETWORK_PASSPHRASE) as any;
    operations = tx.innerTransaction ? [] : tx.operations;
  } catch {
    throw new BadRequest("xdr is not a transaction");
  }
  const contracts = [env.VAULT_ID, env.PERPDEX_ID, token];
  const allowed = (op: any) => {
    if (op.type === "changeTrust") return op.line?.code === asset.code && op.line?.issuer === asset.issuer;
    if (op.type !== "invokeHostFunction") return false;
    const fn = op.func;
    const name = typeof fn.switch === "function" ? fn.switch().name : fn.type;
    if (name !== "hostFunctionTypeInvokeContract") return false;
    const call = typeof fn.invokeContract === "function" ? fn.invokeContract() : fn.invokeContract;
    const target = typeof call.contractAddress === "function" ? call.contractAddress() : call.contractAddress;
    return contracts.includes(Address.fromScAddress(target).toString());
  };
  if (operations.length !== 1 || !allowed(operations[0])) throw new BadRequest("transaction is not allowed here");
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === "/api/keeper/runs" || path === "/api/keeper/calls") {
    if (req.method !== "GET") {
      return new Response(
        JSON.stringify({ error: "Method not allowed" }),
        {
          status: 405,
          headers: {
            "content-type": "application/json",
            "Allow": "GET"
          }
        }
      );
    }
    const limit = parseLimit(url.searchParams.get("limit"));
    try {
      if (path === "/api/keeper/runs") {
        return json(await listRuns(env.DB, limit));
      }
      return json(await listCalls(env.DB, limit));
    } catch {
      return json({ error: "Keeper log unavailable" }, 500);
    }
  }

  const n: Net = { rpcUrl: env.RPC_URL, passphrase: env.NETWORK_PASSPHRASE };
  const asset = new Asset(env.ASSET_CODE, env.ASSET_ISSUER);
  const token = asset.contractId(env.NETWORK_PASSPHRASE);

  const body = await readBody(req, env.LIMITER);
  if (body instanceof Response) return body;

  if (path === "/api/state") {
    const q = new URL(req.url).searchParams.get("addr");
    const who = q ? account(q) : null;
    const [
      state,
      config,
      paused,
      nextId,
      xlmLong,
      xlmShort,
      btcLong,
      btcShort,
      ethLong,
      ethShort
    ] = await Promise.all([
      read(n, env.VAULT_ID, "state"),
      read(n, env.VAULT_ID, "config"),
      read(n, env.VAULT_ID, ("paused")),
      read(n, env.VAULT_ID, "next_id"),
      getExposure(n, env.VAULT_ID, "XLM", 0),
      getExposure(n, env.VAULT_ID, "XLM", 1),
      getExposure(n, env.VAULT_ID, "BTC", 0),
      getExposure(n, env.VAULT_ID, "BTC", 1),
      getExposure(n, env.VAULT_ID, "ETH", 0),
      getExposure(n, env.VAULT_ID, "ETH", 1),
    ]);
    const wallet = who
      ? { balance: await balance(n, token, who), reserved: await read(n, env.VAULT_ID, "wallet_reserved", [addr(who)]) }
      : null;
    const assetInfo = { code: env.ASSET_CODE, issuer: env.ASSET_ISSUER, contract: token };
    return json({
      state,
      config,
      wallet,
      asset: assetInfo,
      vault: env.VAULT_ID,
      network: env.NETWORK_PASSPHRASE,
      paused,
      nextId,
      perpdex: env.PERPDEX_ID,
      exposure: {
        XLM: { long: xlmLong, short: xlmShort },
        BTC: { long: btcLong, short: btcShort },
        ETH: { long: ethLong, short: ethShort }
      }
    });
  }

  if (path === "/api/protection") {
    return json(await read(n, env.VAULT_ID, "protection", [u64(new URL(req.url).searchParams.get("id"))]));
  }

  if (req.method === "GET" && path === "/api/position") {
    const id = new URL(req.url).searchParams.get("id");
    return json(await read(n, env.PERPDEX_ID, "get_position", [u64(id)]));
  }

  if (req.method === "GET" && path === "/api/vol-tables") {
    const stored = await env.KV.get("vol-tables");
    const data = stored ?? JSON.stringify(volTables);
    return new Response(data, {
      headers: {
        "content-type": "application/json"
      }
    });
  }

  if (req.method === "GET" && path === "/api/settled-events") {
    return json(await listSettledEvents(env.DB));
  }

  if (path === "/api/quote") {
    const q = await makeQuote(body, {
      secret: env.PRICER_SECRET,
      vault: env.VAULT_ID,
      perpdex: env.PERPDEX_ID,
      volTables: await readVolTables(env.KV, volTables),
      now: () => BigInt(Math.floor(Date.now() / 1000)),
      nonce: randomNonce,
      position: async (id) => (await read(n, env.PERPDEX_ID, "get_position", [u64(id)])) as Position,
      vaultState: async () => (await read(n, env.VAULT_ID, "state")) as { capital: bigint; reserved: bigint; locked: bigint },
      exposure: async (asset, dir) => (await read(n, env.VAULT_ID, "exposure", [
        xdr.ScVal.scvSymbol(asset),
        xdr.ScVal.scvU32(dir === "long" ? 0 : 1)
      ])) as bigint,
      depth: async (asset) => readDepth(env.KV, asset),
      shock: async (asset) => readShock(env.KV, asset),
      shockChecked: async (asset) => readShockChecked(env.KV, asset),
    });
    const args = [xdr.ScVal.fromXDR(q.xdr, "base64"), nativeToScVal(Buffer.from(q.signature, "hex"))];
    const shown = { quote: q.quote, breakdown: q.breakdown, signature: q.signature };
    try {
      return json({ ...shown, tx: await prepareInvoke(n, q.quote.trader, env.VAULT_ID, "buy_protection", args) });
    } catch (e) {
      if (e instanceof Rejected) return json({ ...shown, rejected: { name: e.name, needs: e.needs } });
      throw e;
    }
  }

  if (path === "/api/submit") {
    if (typeof body.xdr !== "string") throw new BadRequest("xdr required");
    if (body.xdr.length > 20_000) throw new BadRequest("xdr too large");
    assertRelayable(body.xdr, env, asset, token);
    return json(await submit(n, body.xdr));
  }

  return json({ error: "not found" }, 404);
}


// The faucet exists only on throwaway networks.
const FAUCET_NETWORKS = ["Test SDF Network ; September 2015", "Standalone Network ; February 2017"];

// Enough collateral for the demo's 60,000 USD position at 20x.
const FAUCET_AMOUNT = "5000";

async function transaction(env: Env, n: Net, asset: Asset, body: Record<string, unknown>): Promise<Response> {
  const token = asset.contractId(env.NETWORK_PASSPHRASE);
  const action = String(body.action);
  const source = account(body.source);
  if (action === "trust") return json({ tx: await prepareTrust(n, source, asset) });
  if (action === "open") {
    const assetName = body.asset;
    if (assetName !== "XLM" && assetName !== "BTC" && assetName !== "ETH") {
      throw new BadRequest("unsupported asset");
    }
    if (body.direction !== "long" && body.direction !== "short") {
      throw new BadRequest("direction must be long or short");
    }
    if (!Number.isInteger(body.leverage) || (body.leverage as number) < 1 || (body.leverage as number) > 20) {
      throw new BadRequest("leverage must be an integer from 1 to 20");
    }
    // A short balance fails inside the token with a code that reads as a PerpDEX error.
    const collateral = parseUnits(body.collateral);
    const fee = (collateral * BigInt(body.leverage as number) + 999n) / 1_000n;
    if (((await balance(n, token, source)) ?? 0n) < collateral + fee) {
      throw new BadRequest(`not enough ${env.ASSET_CODE} for the collateral and fee`);
    }
    const tx = await prepareInvoke(n, source, env.PERPDEX_ID, "open_position", [
      addr(source),
      xdr.ScVal.scvSymbol(assetName),
      xdr.ScVal.scvU32(body.direction === "long" ? 0 : 1),
      nativeToScVal(collateral, { type: "i128" }),
      xdr.ScVal.scvU32(body.leverage as number),
      // shortcut: no slippage bound on testnet; pass acceptable_price before real funds.
      xdr.ScVal.scvVoid(),
    ], PERPDEX_ERRORS);
    return json({ tx });
  }
  if (action === "close") {
    const args = [u64(body.positionId), xdr.ScVal.scvVoid()];
    return json({ tx: await prepareInvoke(n, source, env.PERPDEX_ID, "close_position", args, PERPDEX_ERRORS) });
  }

  const call: Record<string, () => [string, xdr.ScVal[]]> = {
    deposit: () => ["deposit_capital", [addr(source), i128(body.amount)]],
    withdraw_request: () => ["withdraw_request", [i128(body.amount)]],
    withdraw_execute: () => ["withdraw_execute", []],
    pause: () => ["pause", [addr(source)]],
    settle: () => ["settle", [u64(body.id)]],
    settle_early: () => ["settle_early", [u64(body.id)]],
  };

  if (!Object.hasOwn(call, action)) throw new BadRequest("unknown action");
  const [method, args] = call[action]();
  return json({ tx: await prepareInvoke(n, source, env.VAULT_ID, method, args) });
}

async function faucet(env: Env, n: Net, asset: Asset, body: Record<string, unknown>): Promise<Response> {
  const token = asset.contractId(env.NETWORK_PASSPHRASE);
  if (!FAUCET_NETWORKS.includes(env.NETWORK_PASSPHRASE)) throw new BadRequest("no faucet on this network");
  const to = account(body.addr);
  const cooldown = `faucet:${to}`;
  if (await env.KV.get(cooldown)) throw new BadRequest("faucet already used by this address today");
  const bal = await balance(n, token, to);
  if (bal === null) throw new BadRequest(`add a trustline to ${env.ASSET_CODE} first`);
  if (bal >= parseUnits(FAUCET_AMOUNT)) throw new BadRequest(`you already hold ${FAUCET_AMOUNT}+ ${env.ASSET_CODE}`);
  const receipt = await pay(n, env.FAUCET_SECRET, asset, to, FAUCET_AMOUNT);
  if (receipt.status === "SUCCESS") await env.KV.put(cooldown, "1", { expirationTtl: 86_400 });
  return json(receipt);
}

// Sent with the page. connect-src lists every host the page calls.
const PAGE_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; connect-src 'self' https://friendbot.stellar.org; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** The testnet demo Worker (env.demo): the page, the faucet and unsigned demo transactions. It is
 * bound to no pricer or keeper key; every other API call goes to the pricer Worker. */
async function demoRoute(req: Request, env: Env, pricer: NonNullable<Env["PRICER"]>): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (env.ASSETS && !path.startsWith("/api/")) {
    const page = await env.ASSETS.fetch(req);
    const res = new Response(page.body, page);
    for (const [name, value] of Object.entries(PAGE_HEADERS)) res.headers.set(name, value);
    return res;
  }
  if (path !== "/api/tx" && path !== "/api/faucet") return pricer.fetch(req);
  const body = await readBody(req, env.LIMITER);
  if (body instanceof Response) return body;
  const n: Net = { rpcUrl: env.RPC_URL, passphrase: env.NETWORK_PASSPHRASE };
  const asset = new Asset(env.ASSET_CODE, env.ASSET_ISSUER);
  return await (path === "/api/tx" ? transaction : faucet)(env, n, asset, body);
}

export async function keep(env: Env): Promise<void> {
  const n: Net = {
    rpcUrl: env.RPC_URL,
    passphrase: env.NETWORK_PASSPHRASE
  };

  const safeId = (value: unknown): number => {
    if (typeof value !== "bigint" && typeof value !== "number") {
      throw new Error("Invalid protection ID");
    }

    const id = Number(value);

    if (!Number.isSafeInteger(id) || id < 0) {
      throw new Error("Protection ID is out of range");
    }

    return id;
  };

  await runKeeper({
    now: () => Math.floor(Date.now() / 1000),

    nextId: async () => {
      const value = await read(n, env.VAULT_ID, "next_id");
      return safeId(value);
    },

    store: watchStore(env.DB),

    protection: async (id) => {
      try {
        const result = await read(n, env.VAULT_ID, "protection", [
          nativeToScVal(BigInt(id), { type: "u64" })
        ]);

        return result === undefined || result === null
          ? undefined
          : result as KeptProtection;
      } catch (e) {
        if (e instanceof Rejected && e.name === "NotFound") {
          return undefined;
        }

        throw e;
      }
    },

    position: async (perpdex, id) => {
      try {
        const result = await read(n, perpdex, "get_position", [
          nativeToScVal(id, { type: "u64" })
        ]);

        return result === undefined || result === null
          ? undefined
          : result as { status: number };
      } catch (e) {
        if (e instanceof Rejected && e.name === "NotFound") {
          return undefined;
        }

        throw e;
      }
    },

    call: async (method, id) => {
      const receipt = await invokeAs(
        n,
        env.KEEPER_SECRET,
        env.VAULT_ID,
        method,
        [nativeToScVal(BigInt(id), { type: "u64" })]
      );
      return receipt;
    },

    record: (row) => insertCall(env.DB, row),

    recordRun: (row) => insertRun(env.DB, row),

    log: (msg) => console.error(`[keeper] ${msg}`)
  }, {
    maxSync: 10,
    maxSettlements: 3,
    maxAttempts: 5,
    maxPolls: 5,
  });
};



export async function watchShock(env: Env): Promise<void> {
  const raw = await env.KV.get("vol-tables");

  const tables = (
    raw === null ? volTables : JSON.parse(raw)
  ) as Record<string, VolTable>;

  const assets = ["XLM", "BTC", "ETH"] as const;
  const checked: string[] = [];

  for (const asset of assets) {
    try {
      // A new deployment has no depth until the daily cron; without it nothing can be quoted.
      if (await readDepth(env.KV, asset) === null) {
        await writeDepth(env.KV, asset, await depthUsd(asset));
      }

      const bucket = tables[asset]?.buckets["3600"];
      if (!bucket) {
        throw new Error(`Missing volatility bucket for ${asset}`);
      }

      const threshold = 2 * Math.max(bucket.down, bucket.up);
      if (!Number.isFinite(threshold) || threshold <= 0) {
        throw new Error(`Invalid volatility threshold for ${asset}`);
      }

      const closes = await recentCloses(asset, 60, 60);
      if (closes.length !== 61) {
        throw new Error(`Not enough price data for ${asset}`);
      }

      const sigma = realizedVol(closes, 60);
      if (!Number.isFinite(sigma)) {
        throw new Error(`Invalid realized volatility for ${asset}`);
      }

      if (sigma > threshold) {
        const now = Math.floor(Date.now() / 1000);
        const shock = {
          factor: 2,
          until: now + 900
        };

        await writeShock(env.KV, asset, shock);

        console.warn(
          `[shock] ${asset}: sigma=${sigma}, threshold=${threshold}`
        );
      }
      checked.push(asset);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);

      console.error(`[shock] ${asset} failed: ${message}`);
    }
  }
  await writeShockChecked(env.KV, checked);
}

/** Copies new `settled` events into D1, so a page view costs one query instead of an RPC scan. */
export async function cacheSettled(env: Env): Promise<void> {
  const n: Net = { rpcUrl: env.RPC_URL, passphrase: env.NETWORK_PASSPHRASE };
  const { events, cursor } = await readSettledEvents(n, env.VAULT_ID, await eventCursor(env.DB));
  await saveSettledEvents(env.DB, events, cursor);
}

export async function refreshDepth(env: Env): Promise<void> {
  const assets = ["XLM", "BTC", "ETH"] as const;

  for (const asset of assets) {
    try {
      const depth = await depthUsd(asset);
      await writeDepth(env.KV, asset, depth);

      console.log(`[depth] ${asset}: ${depth} USD`);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);

      console.error(`[depth] ${asset} failed: ${message}`);
    }
  }
}


export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await (env.PRICER ? demoRoute(req, env, env.PRICER) : route(req, env));
    } catch (e) {
      return failure(e);
    }
  },
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    switch (event.cron) {
      case "* * * * *":
        ctx.waitUntil(keep(env));
        ctx.waitUntil(cacheSettled(env));
        break;
      case "*/5 * * * *":
        ctx.waitUntil(watchShock(env));
        break;
      case "0 0 * * *":
        ctx.waitUntil(refreshDepth(env));
        ctx.waitUntil(pruneRuns(env.DB, Math.floor(Date.now() / 1000)));
        break;
      default:
        console.warn(`[cron] Unknown schedule: ${event.cron}`);
    }
  }
};
