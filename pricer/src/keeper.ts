import type { Receipt } from "./chain.ts";

export interface KeptProtection { status: number; t_expire: bigint; perpdex: string; position_id: bigint }
/** What the keeper remembers about an unsettled protection, so it only reads the chain when needed. */
export interface Watch { id: number; t_expire: number; perpdex: string; position_id: bigint }
export interface CallRow {
    run_started_at: number;
    protection_id: number;
    method: "settle" | "settle_early";
    outcome: "settled" | "failed" | "skipped";
    tx_hash: string | null;
    error: string | null;
    t_expire: number;
    ledger: number | null;
    ledger_closed_at: number | null;
    latency_s: number | null;
    payout: bigint | null;
}
export interface RunRow {
    started_at: number;
    finished_at: number;
    cursor: number;
    next_id: number;
    settled: number;
    failed: number;
    skipped: number;
}
export interface WatchStore {
    /** First protection id not yet copied into the store. */
    nextToSync: () => Promise<number>;
    add: (id: number, watch: Watch | null) => Promise<void>;  // null: nothing left to do
    /** Expired and unsettled, fewest failed attempts first, then oldest. */
    due: (now: number, limit: number) => Promise<Watch[]>;
    /** Not yet expired, least recently checked first. */
    open: (now: number, limit: number) => Promise<Watch[]>;
    done: (id: number) => Promise<void>;
    failed: (id: number) => Promise<void>;
    checked: (id: number, now: number) => Promise<void>;
}
export interface KeeperDeps {
    now: () => number;
    nextId: () => Promise<number>;
    store: WatchStore;
    protection: (id: number) => Promise<KeptProtection | undefined>;
    position: (perpdex: string, id: bigint) => Promise<{ status: number } | undefined>;
    call: (method: "settle" | "settle_early", id: number) => Promise<Receipt>;
    log: (msg: string) => void;
    record: (row: CallRow) => Promise<void>;
    recordRun: (row: RunRow) => Promise<void>;
}
export interface KeeperLimits {
    maxSync: number;
    maxSettlements: number;  // successes; a failure must not use up the run
    maxAttempts: number;     // keeps one run inside the Worker subrequest limit
    maxPolls: number;
}
const NO_LIMITS: KeeperLimits = { maxSync: 1_000, maxSettlements: 1_000, maxAttempts: 1_000, maxPolls: 1_000 };

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function runKeeper(d: KeeperDeps, limits: KeeperLimits = NO_LIMITS): Promise<void> {
    const startedAt = d.now();
    let settled = 0;
    let failed = 0;
    let skipped = 0;
    let attempts = 0;
    const room = () => settled < limits.maxSettlements && attempts < limits.maxAttempts;

    const fail = (id: number, error: unknown) => {
        d.log(`#${id} failed: ${messageOf(error)}`);
        failed++;
    };

    const nextId = await d.nextId();
    let cursor = await d.store.nextToSync();
    for (let n = 0; cursor < nextId && n < limits.maxSync; n++) {
        try {
            const p = await d.protection(cursor);
            await d.store.add(cursor, p && p.status === 0
                ? { id: cursor, t_expire: Number(p.t_expire), perpdex: p.perpdex, position_id: p.position_id }
                : null);
        } catch (error) {
            fail(cursor, error);
            // The contract traps on an entry it cannot decode (stored with an older layout). Nobody
            // can settle it, so move past it; anything else is retried next run.
            if (!messageOf(error).includes("Error(WasmVm, InvalidAction)")) break;
            await d.store.add(cursor, null);
        }
        cursor++;
    }

    const attempt = async (w: Watch, method: CallRow["method"]) => {
        attempts++;
        const row: CallRow = {
            run_started_at: startedAt,
            protection_id: w.id,
            method,
            t_expire: w.t_expire,
            outcome: "failed",
            tx_hash: null,
            error: null,
            ledger: null,
            ledger_closed_at: null,
            latency_s: null,
            payout: null,
        };
        try {
            const receipt = await d.call(method, w.id);
            row.tx_hash = receipt.hash;
            row.ledger = receipt.ledger ?? null;
            row.ledger_closed_at = receipt.createdAt ?? null;
            if (receipt.status === "SUCCESS") {
                row.outcome = "settled";
                row.payout = typeof receipt.result === "bigint" ? receipt.result : null;
                if (method === "settle" && receipt.createdAt !== undefined) {
                    row.latency_s = receipt.createdAt - w.t_expire;
                }
            } else {
                row.error = receipt.status.slice(0, 400);
            }
        } catch (error) {
            if (error instanceof Error && error.name === "AlreadySettled") {
                row.outcome = "skipped";
                row.error = error.name;
            } else {
                row.error = (error instanceof Error && error.name !== "Error" ? error.name : messageOf(error)).slice(0, 400);
            }
        }
        if (row.outcome === "settled") settled++;
        else if (row.outcome === "skipped") skipped++;
        else failed++;
        try {
            await d.record(row);
        } catch (error) {
            d.log(`#${w.id} recording failed: ${messageOf(error)}`);
        }
        if (row.outcome === "failed") await d.store.failed(w.id);
        else await d.store.done(w.id);
    };

    for (const w of await d.store.due(startedAt, limits.maxAttempts)) {
        if (!room()) break;
        try {
            await attempt(w, "settle");
        } catch (error) {
            fail(w.id, error);
        }
    }

    for (const w of await d.store.open(startedAt, limits.maxPolls)) {
        if (!room()) break;
        try {
            await d.store.checked(w.id, d.now());
            const position = await d.position(w.perpdex, w.position_id);
            if (position && position.status !== 0) {
                await attempt(w, "settle_early");
            }
        } catch (error) {
            fail(w.id, error);
        }
    }

    try {
        await d.recordRun({ started_at: startedAt, finished_at: d.now(), cursor, next_id: nextId, settled, failed, skipped });
    } catch (error) {
        d.log(`Run recording failed: ${messageOf(error)}`);
    }
}
