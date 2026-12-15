import type { CallRow, RunRow } from "./keeper.ts";
import { BadRequest } from "./service.ts";

export interface DB {
    prepare(sql: string): PreparedStatement;
}

export interface PreparedStatement {
    bind(...params: (string | number | bigint | null)[]): PreparedStatement;
    run(): Promise<{ success: boolean }>;
    all(): Promise<{ results: unknown[] }>;
}

export async function insertCall(
    db: DB,
    row: CallRow
): Promise<void> {
    await db.prepare(`
        INSERT INTO keeper_calls (
            run_started_at,
            protection_id,
            method,
            outcome,
            tx_hash,
            error,
            t_expire,
            ledger,
            ledger_closed_at,
            latency_s,
            payout
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
        row.run_started_at,
        row.protection_id,
        row.method,
        row.outcome,
        row.tx_hash,
        row.error,
        row.t_expire,
        row.ledger,
        row.ledger_closed_at,
        row.latency_s,
        row.payout === null ? null : String(row.payout)
    ).run();
}

export async function insertRun(
    db: DB,
    row: RunRow
): Promise<void> {
    await db.prepare(`
        INSERT INTO keeper_runs (
            started_at,
            finished_at,
            cursor,
            next_id,
            settled,
            failed,
            skipped
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
        row.started_at,
        row.finished_at,
        row.cursor,
        row.next_id,
        row.settled,
        row.failed,
        row.skipped
    ).run();
}

type StoredCallRow = Omit<CallRow, "payout"> & {
    payout: string | null;
};

export async function listCalls(
    db: DB,
    limit: number
): Promise<CallRow[]> {
    const { results } = await db.prepare(`
        SELECT
            run_started_at,
            protection_id,
            method,
            outcome,
            tx_hash,
            error,
            t_expire,
            ledger,
            ledger_closed_at,
            latency_s,
            payout
        FROM keeper_calls
        ORDER BY id DESC
        LIMIT ?
    `).bind(limit).all();

    return (results as StoredCallRow[]).map(row => ({
        ...row,
        payout: row.payout === null ? null : BigInt(row.payout)
    }));
}

export async function listRuns(
    db: DB,
    limit: number
): Promise<RunRow[]> {
    const { results } = await db.prepare(`
        SELECT
            started_at,
            finished_at,
            cursor,
            next_id,
            settled,
            failed,
            skipped
        FROM keeper_runs
        ORDER BY id DESC
        LIMIT ?
    `).bind(limit).all();
    return (results as RunRow[]).map(row => ({ ...row }));
}

export function parseLimit(raw: string | null): number {
    if (raw === null) {
        return 100;
    }
    if (!/^\d+$/.test(raw)) {
        throw new BadRequest("limit must be an integer from 1 to 500");
    }
    const limit = Number(raw);
    if (limit < 1 || limit > 500) {
        throw new BadRequest("limit must be an integer from 1 to 500");
    }
    return limit;
}