import type { SettledEvent } from "./chain.ts";
import type { CallRow, RunRow, Watch, WatchStore } from "./keeper.ts";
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

export function watchStore(db: DB): WatchStore {
    const rows = async (sql: string, ...params: (string | number)[]) =>
        (await db.prepare(sql).bind(...params).all()).results as Record<string, unknown>[];
    const run = async (sql: string, ...params: (string | number)[]) => {
        await db.prepare(sql).bind(...params).run();
    };
    const watches = async (where: string, ...params: number[]): Promise<Watch[]> =>
        (await rows(`SELECT id, t_expire, perpdex, position_id FROM keeper_watch WHERE done = 0 AND ${where}`, ...params))
            .map((r) => ({
                id: Number(r.id),
                t_expire: Number(r.t_expire),
                perpdex: String(r.perpdex),
                position_id: BigInt(String(r.position_id)),
            }));

    return {
        nextToSync: async () =>
            Number((await rows("SELECT COALESCE(MAX(id) + 1, 0) AS next FROM keeper_watch"))[0].next),
        add: (id, w) => run(
            "INSERT OR IGNORE INTO keeper_watch (id, done, t_expire, perpdex, position_id) VALUES (?, ?, ?, ?, ?)",
            id, w ? 0 : 1, w?.t_expire ?? 0, w?.perpdex ?? "", String(w?.position_id ?? 0),
        ),
        due: (now, limit) => watches("t_expire <= ? ORDER BY attempts, t_expire LIMIT ?", now, limit),
        open: (now, limit) => watches("t_expire > ? ORDER BY checked_at, id LIMIT ?", now, limit),
        done: (id) => run("UPDATE keeper_watch SET done = 1 WHERE id = ?", id),
        failed: (id) => run("UPDATE keeper_watch SET attempts = attempts + 1 WHERE id = ?", id),
        checked: (id, now) => run("UPDATE keeper_watch SET checked_at = ? WHERE id = ?", now, id),
    };
}

/** Run rows are one a minute; the calls, which are the settlement evidence, are kept. */
export async function pruneRuns(db: DB, now: number): Promise<void> {
    await db.prepare("DELETE FROM keeper_runs WHERE started_at < ?").bind(now - 30 * 86_400).run();
}

export async function eventCursor(db: DB): Promise<string | null> {
    const { results } = await db.prepare("SELECT value FROM state WHERE key = 'event-cursor'").all();
    return (results as { value: string }[])[0]?.value ?? null;
}

export async function saveSettledEvents(db: DB, events: SettledEvent[], cursor: string): Promise<void> {
    for (const e of events) {
        await db.prepare("INSERT OR IGNORE INTO settled_events (protection_id, early, degraded, tx_hash) VALUES (?, ?, ?, ?)")
            .bind(String(e.protection_id), e.early ? 1 : 0, e.degraded ? 1 : 0, e.txHash).run();
    }
    await db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES ('event-cursor', ?)").bind(cursor).run();
}

export async function listSettledEvents(db: DB): Promise<SettledEvent[]> {
    const { results } = await db.prepare(
        "SELECT protection_id, early, degraded, tx_hash FROM settled_events ORDER BY CAST(protection_id AS INTEGER) DESC LIMIT 200",
    ).all();
    return (results as Record<string, unknown>[]).map((r) => ({
        protection_id: BigInt(String(r.protection_id)),
        early: Boolean(r.early),
        degraded: Boolean(r.degraded),
        txHash: String(r.tx_hash),
    }));
}
