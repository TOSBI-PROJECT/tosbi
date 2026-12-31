import type { Shock, VolTable } from "./service.ts";
import type { KV } from "./worker.ts";

export function depthKey(asset: string): string {
    return `depth:${asset}`;
}

export function shockKey(asset: string): string {
    return `shock:${asset}`;
}

export async function writeDepth(kv: KV, asset: string, depth: number): Promise<void> {
    if (!Number.isFinite(depth) || depth < 0) {
        throw new Error(`Invalid market depth for ${asset}`);
    }
    // Refreshed daily; expiring means a stalled cron stops quotes instead of pricing on old depth.
    return kv.put(depthKey(asset), String(depth), { expirationTtl: 3 * 86_400 });
}

export async function readDepth(kv: KV, asset: string): Promise<number | null> {
    const raw = await kv.get(depthKey(asset));
    if (raw === null) {
        return null;
    }
    if (raw.trim() === "") {
        throw new Error(`Invalid market depth for ${asset}`);
    }
    const depth = Number(raw);
    if (!Number.isFinite(depth) || depth < 0) {
        throw new Error(`Invalid market depth for ${asset}`);
    }
    return depth;
}

export async function writeShock(kv: KV, asset: string, shock: Shock): Promise<void> {
    if (!Number.isFinite(shock.factor) || shock.factor <= 0 || !Number.isSafeInteger(shock.until)) {
        throw new Error(`Invalid market shock for ${asset}`);
    }
    return kv.put(shockKey(asset), JSON.stringify(shock), { expirationTtl: 900 });
}

export async function readShock(kv: KV, asset: string): Promise<Shock | null> {
    const raw = await kv.get(shockKey(asset));
    if (raw === null) {
        return null;
    }
    const shock : unknown = JSON.parse(raw);
    if (typeof shock !== "object" || shock === null
        || !("factor" in shock) || !("until" in shock)
        || typeof shock.factor !== "number"
        || !Number.isFinite(shock.factor) || shock.factor <= 0
        || typeof shock.until !== "number"
        || !Number.isSafeInteger(shock.until)
    ) {
        throw new Error(`Invalid shock for ${asset}`);
    }
    return {
        factor: shock.factor,
        until: shock.until
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ValidSigma(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 3;
}

export async function readVolTables(kv: KV, bundle: Record<string, VolTable>): Promise<Record<string, VolTable>> {
    const raw = await kv.get("vol-tables");
    if (raw === null) {
        return bundle;
    }
    try {
        const tables: unknown = JSON.parse(raw)
        if (!isRecord(tables)) {
            return bundle;
        }
        for (const asset of Object.keys(bundle)) {
            const table = tables[asset];
            if (!isRecord(table) || !isRecord(table.buckets)) {
                return bundle;
            }
            if (Object.keys(table.buckets).length !== Object.keys(bundle[asset].buckets).length) {
                return bundle;
            }
            for (const duration of Object.keys(bundle[asset].buckets)) {
                const buckets = table.buckets[duration];
                if (!isRecord(buckets) || !ValidSigma(buckets.up) || !ValidSigma(buckets.down)) {
                    return bundle;
                }
            }
        }
        return tables as Record<string, VolTable>;
    } catch {
        return bundle;
    }
}
const SHOCK_CHECKED = "shock-checked";

/** One key for all assets keeps KV writes inside the free tier. */
export async function writeShockChecked(kv: KV, assets: string[]): Promise<void> {
    return kv.put(SHOCK_CHECKED, JSON.stringify(assets), { expirationTtl: 900 });
}

export async function readShockChecked(kv: KV, asset: string): Promise<boolean> {
    const raw = await kv.get(SHOCK_CHECKED);
    return raw !== null && (JSON.parse(raw) as string[]).includes(asset);
}
