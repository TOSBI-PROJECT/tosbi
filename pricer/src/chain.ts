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
];

export class Rejected extends Error {
  name: string;
  needs: string[];
  constructor(raw: string, needs: string[] = []) {
    super(raw);
    const code = Number(raw.match(/Error\(Contract, #(\d+)\)/)?.[1]);
    this.name = needs.length ? "AuthRequired" : (ERRORS[code] ?? "Failed");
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

export async function readSettledEvents(n: Net, vault: string): Promise<SettledEvent[]> {
  const s = server(n);
  const health = await s.getHealth();
  const oldest = health.oldestLedger;
  const topic = xdr.ScVal.scvSymbol("settled").toXDR("base64");
  const filters: rpc.Api.EventFilter[] = [
    {
      type: "contract",
      contractIds: [vault],
      topics: [[topic, "*"]]
    }
  ]
  let result = await s.getEvents({
    startLedger: oldest,
    filters
  });
  const events: SettledEvent[] = [];
  while (result.events.length > 0) {
    for (const event of result.events) {
      const protectionId = scValToNative(event.topic[1]);
      const value = scValToNative(event.value);
      if (typeof protectionId !== "bigint" || !value || typeof value.early !== "boolean" || typeof value.degraded !== "boolean" || typeof event.txHash !== "string") {
        continue
      }
      events.push({
        protection_id: protectionId,
        early: value.early,
        degraded: value.degraded,
        txHash: event.txHash
      })
    }
    const preCursor = result.cursor;
    result = await s.getEvents({
      cursor: preCursor,
      filters
    });
    if (result.events.length > 0 && result.cursor === preCursor) {
      throw new Error("Event pagination cursor did not advance");
    }
  }
  return events;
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
export async function prepareInvoke(n: Net, source: string, contract: string, method: string, args: xdr.ScVal[]): Promise<string> {
  const s = server(n);
  const tx = builder(n, await s.getAccount(source)).addOperation(new Contract(contract).call(method, ...args)).build();
  const sim = await s.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Rejected(sim.error);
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