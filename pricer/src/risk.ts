import type { Shock } from "./service.ts";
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
    return kv.put(depthKey(asset), String(depth));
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