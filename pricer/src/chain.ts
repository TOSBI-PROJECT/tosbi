import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

export interface Net {
  rpcUrl: string;
  passphrase: string;
}

export const ERRORS: string[] = [
  "",
  "InvalidAmount",
  "InvalidQuote",
  "QuoteExpired",
  "NonceUsed",
  "Unauthorized",
  "AmountOutOfRange",
  "InsufficientCapital",
  "WalletCapExceeded",
  "NotFound",
  "AlreadySettled",
  "WithdrawalPending",
  "NoWithdrawal",
  "WithdrawalLocked",
  "PaymentFailed",
  "Paused",
  "AssetDisabled",
  "PerpdexNotAllowed",
  "PositionMismatch",
  "MarkMoved",
  "PositionTooNew",
  "AlreadyCovered",
  "UtilizationCap",
  "ConcentrationCap",
  "NotExpired",
  "NotClosed",
  "OracleStale",
  "Timelocked",
  "NoChange",
  "PositionUnavailable",
  "PositionNotOpen",
  "PositionOwnerMismatch",
  "PositionAssetMismatch",
  "PositionDirectionMismatch",
  "PositionSizeInsufficient",
  "InvalidParams",
];

// The PerpDEX (TOSBI-PROJECT/PerpDEX) numbers its errors independently of the vault.
export const PERPDEX_ERRORS: string[] = [
  "",
  "CollateralTooSmall",
  "InvalidAmount",
  "InvalidLeverage",
  "UnknownMarket",
  "PriceUnavailable",
  "PriceStale",
  "PriceNotAcceptable",
  "SideCapExceeded",
  "PositionNotFound",
  "PositionNotOpen",
  "OrderNotPending",
  "TriggerNotReached",
  "InvalidTrigger",
  "NotLiquidatable",
  "PositionLiquidatable",
  "InsufficientLiquidity",
];

export class Rejected extends Error {
  name: string;
  needs: string[];
  constructor(raw: string, needs: string[] = [], errors: string[] = ERRORS) {
    super(raw);
    const code = Number(raw.match(/Error\(Contract, #(\d+)\)/)?.[1]);
    this.name = needs.length ? "AuthRequired" : (errors[code] ?? "Failed");
    this.needs = needs;
  }
}

const READER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const server = (n: Net) => new rpc.Server(n.rpcUrl, { allowHttp: n.rpcUrl.startsWith("http://") });

function builder(n: Net, account: Account) {
  return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: n.passphrase }).setTimeout(120);
}

export async function read(n: Net, contract: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
  const tx = builder(n, new Account(READER, "0")).addOperation(new Contract(contract).call(method, ...args)).build();
  const sim = await server(n).simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Rejected(sim.error);
  return sim.result ? scValToNative(sim.result.retval) : undefined;
}

export interface SettledEvent {
  protection_id: bigint;
  early: boolean;
  degraded: boolean;
  txHash: string;
}
type EventReader = Pick<rpc.Server, "getHealth" | "getEvents">;
/** Reads `settled` events after `from` (or all the RPC still keeps), a few pages at a time. */
export async function readSettledEvents(
  n: Net,
  vault: string,
  from: string | null = null,
  s: EventReader = server(n),
  maxPages = 5,
): Promise<{ events: SettledEvent[]; cursor: string }> {
  const topic = xdr.ScVal.scvSymbol("settled").toXDR("base64");
  const filters: rpc.Api.EventFilter[] = [{ type: "contract", contractIds: [vault], topics: [[topic, "*"]] }];
  const { oldestLedger, latestLedger } = await s.getHealth();
  // A cursor older than the RPC's retention is rejected, so start over from what it still has.
  const expired = from !== null && BigInt(from.split("-")[0]) >> 32n < BigInt(oldestLedger);
  let cursor = expired ? null : from;
  const end = (BigInt(latestLedger) << 32n) | 0xffffffffn;
  const events: SettledEvent[] = [];
  for (let page = 0; page < maxPages; page++) {
    const result = await s.getEvents(cursor === null ? { startLedger: oldestLedger, filters } : { cursor, filters });
    for (const event of result.events) {
      const protectionId = scValToNative(event.topic[1]);
      const value = scValToNative(event.value);
      if (
        typeof protectionId !== "bigint" ||
        !value ||
        typeof value.early !== "boolean" ||
        typeof value.degraded !== "boolean" ||
        typeof event.txHash !== "string"
      ) {
        continue;
      }
      events.push({ protection_id: protectionId, early: value.early, degraded: value.degraded, txHash: event.txHash });
    }
    if (result.cursor === cursor) break;
    cursor = result.cursor;
    if (BigInt(cursor.split("-")[0]) >= end) break;
  }
  return { events, cursor: cursor ?? "" };
}

function authAddress(entry: xdr.SorobanAuthorizationEntry, source: string): string {
  const c = entry.credentials;
  const creds =
    c.type === "sorobanCredentialsAddress" ? c.address
    : c.type === "sorobanCredentialsAddressV2" ? c.addressV2
    : c.type === "sorobanCredentialsAddressWithDelegates" ? c.addressWithDelegates.addressCredentials
    : null;
  return creds ? Address.fromScAddress(creds.address).toString() : source;
}

/** Simulates `method` as `source` and returns an assembled, unsigned transaction. */
export async function prepareInvoke(n: Net, source: string, contract: string, method: string, args: xdr.ScVal[], errors: string[] = ERRORS): Promise<string> {
  const s = server(n);
  const tx = builder(n, await s.getAccount(source)).addOperation(new Contract(contract).call(method, ...args)).build();
  const sim = await s.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Rejected(sim.error, [], errors);
  const needs = (sim.result?.auth ?? []).map((a) => authAddress(a, source)).filter((a) => a !== source);
  if (needs.length) throw new Rejected("requires another signer", needs);
  return rpc.assembleTransaction(tx, sim).build().toXDR();
}

export async function prepareTrust(n: Net, source: string, asset: Asset): Promise<string> {
  const account = await server(n).getAccount(source);
  return builder(n, account).addOperation(Operation.changeTrust({ asset })).build().toXDR();
}

export interface Receipt {
  hash: string;
  status: string;
  ledger?: number;
  createdAt?: number;
  result?: unknown;
}

export async function submit(n: Net, signedXdr: string): Promise<Receipt> {
  const s = server(n);
  const sent = await s.sendTransaction(TransactionBuilder.fromXDR(signedXdr, n.passphrase));
  if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") return { hash: sent.hash, status: sent.status };
  const got = await s.pollTransaction(sent.hash, { attempts: 20 });
  if (got.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    return { hash: sent.hash, status: got.status };
  }
  if (got.status === rpc.Api.GetTransactionStatus.FAILED) {
    return { hash: sent.hash, status: got.status, ledger: got.ledger, createdAt: got.createdAt };
  }
  return { hash: sent.hash, status: got.status, ledger: got.ledger, createdAt: got.createdAt, result: got.returnValue ? scValToNative(got.returnValue) : undefined };
}

export async function pay(n: Net, secret: string, asset: Asset, to: string, amount: string): Promise<Receipt> {
  const kp = Keypair.fromSecret(secret);
  const tx = builder(n, await server(n).getAccount(kp.publicKey()))
    .addOperation(Operation.payment({ destination: to, asset, amount }))
    .build();
  tx.sign(kp);
  return submit(n, tx.toXDR());
}

export async function invokeAs(n: Net, secret: string, contract: string, method: string, args: xdr.ScVal[]): Promise<Receipt> {
  const kp = Keypair.fromSecret(secret);
  const unsignedXdr = await prepareInvoke(n, kp.publicKey(), contract, method, args);
  const tx = TransactionBuilder.fromXDR(unsignedXdr, n.passphrase);
  tx.sign(kp);
  return submit(n, tx.toXDR());
}