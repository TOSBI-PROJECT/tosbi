import type { Receipt } from "./chain.ts";

export interface KeptProtection { status: number; t_expire: bigint; perpdex: string; position_id: Uint8Array; qty: bigint }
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
export interface KeeperDeps {
    now: () => number;
    nextId: () => Promise<number>;
    cursor: { get: () => Promise<number>; set: (id: number) => Promise<void> };  // first id that may still be active
    protection: (id: number) => Promise<KeptProtection | undefined>;
    position: (perpdex: string, id: Uint8Array) => Promise<{ status: number; size: bigint } | undefined>;
    call: (method: "settle" | "settle_early", id: number) => Promise<Receipt>;
    log: (msg: string) => void;
    record: (row: CallRow) => Promise<void>;
    recordRun: (row: RunRow) => Promise<void>;
    scanCursor?: {
        get: () => Promise<number>;
        set: (id: number) => Promise<void>;
    };
}
export interface KeeperLimits {
    maxProtections: number;
    maxSettlements: number;
}
export async function runKeeper(d: KeeperDeps, limits?: KeeperLimits): Promise<void> {
    const startedAt = d.now();
    let settled = 0;
    let failed = 0;
    let skipped = 0;
    const startCursor = await d.cursor.get();
    const nextId = await d.nextId();
    let newCursor = startCursor;
    const savedScanCursor = limits && d.scanCursor ? await d.scanCursor.get() : startCursor;
    const scanStart = savedScanCursor >= startCursor && savedScanCursor < nextId
        ? savedScanCursor
        : startCursor;
    let nextScanCursor = scanStart;
    const maxProtections = limits?.maxProtections ?? Number.POSITIVE_INFINITY;
    const maxSettlements = limits?.maxSettlements ?? Number.POSITIVE_INFINITY;
    let scanned = 0;
    let settlementAttempts = 0;
    for (
        let i = scanStart;
        i < nextId &&
        scanned < maxProtections &&
        settlementAttempts < maxSettlements;
        i++
    ) {
        scanned++;
        nextScanCursor = i + 1;
        try {
            const protection = await d.protection(i);
            if (!protection || protection.status !== 0) {
                if (newCursor === i) {
                    newCursor = i + 1;
                }
                continue;
            }

            const now = d.now();
            let method: CallRow["method"] | null = null;
            if (BigInt(now) >= protection.t_expire) {
                method = "settle";
            } else {
                const position = await d.position(protection.perpdex, protection.position_id);
                if (position && (position.status !== 0 || position.size < protection.qty)) {
                    method = "settle_early";
                }
            }
            if (method === null) {
                continue;
            }
            settlementAttempts++;
            const row: CallRow = {
                run_started_at: startedAt,
                protection_id: i,
                method: method,
                t_expire: Number(protection.t_expire),
                outcome: "failed",
                tx_hash: null,
                error: null,
                ledger: null,
                ledger_closed_at: null,
                latency_s: null,
                payout: null
            }
            try {
                const receipt = await d.call(method, i);
                row.tx_hash = receipt.hash;
                row.ledger = receipt.ledger ?? null;
                row.ledger_closed_at = receipt.createdAt ?? null;
                if (receipt.status === "SUCCESS") {
                    row.outcome = "settled";
                    row.payout = typeof receipt.result === "bigint" ? receipt.result : null;
                    if (row.method === "settle" && receipt.createdAt !== undefined) {
                        row.latency_s = receipt.createdAt - row.t_expire;
                    }
                } else {
                    row.error = receipt.status.slice(0, 400);
                }
            } catch (error) {
                const message = error instanceof Error
                    ? (error.name !== "Error" ? error.name : error.message)
                    : String(error);
                if (error instanceof Error && error.name === "AlreadySettled") {
                    row.outcome = "skipped";
                    row.error = error.name;
                } else {
                    row.error = message.slice(0, 400);
                }
            }
            switch (row.outcome) {
                case "settled":
                    settled++;
                    break;
                case "failed":
                    failed++;
                    break;
                case "skipped":
                    skipped++;
                    break;
            }
            try {
                await d.record(row);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                d.log(`#${i} recording failed: ${message}`);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            d.log(`#${i} failed: ${message}`);
            failed++;
        }
    }
    if (newCursor !== startCursor) {
        await d.cursor.set(newCursor);
    }
    if (limits && d.scanCursor) {
    const resumeAt = nextScanCursor >= nextId
        ? newCursor
        : Math.max(newCursor, nextScanCursor);

    if (resumeAt !== savedScanCursor) {
        await d.scanCursor.set(resumeAt);
    }
}
    const runRow: RunRow = {
        started_at: startedAt,
        finished_at: d.now(),
        cursor: newCursor,
        next_id: nextId,
        settled: settled,
        failed: failed,
        skipped: skipped
    }
    try {
        await d.recordRun(runRow);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        d.log(`Run recording failed: ${message}`);
    }
}