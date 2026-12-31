use soroban_sdk::{contractclient, contracttype, Address, Env, Symbol, Vec};

use crate::{Params, BPS};

// oracle.rs: SEP-40 types (must match Reflector and mock-oracle)
#[contracttype]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[allow(dead_code)]
#[contractclient(name = "OracleClient")]
pub trait Sep40 {
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

pub fn to_7(price: i128, decimals: u32) -> i128 {
    if decimals > 7 {
        price / 10_i128.pow(decimals - 7)
    } else if decimals < 7 {
        price * 10_i128.pow(7 - decimals)
    } else {
        price
    }
}

/// The positive price recorded exactly at `ts`.
fn record(client: &OracleClient, asset: &Asset, ts: u64, decimals: u32) -> Option<i128> {
    client
        .price(asset, &ts)
        .filter(|data| data.timestamp == ts)
        .map(|data| to_7(data.price, decimals))
        .filter(|price| *price > 0)
}

/// Mean of the records in the window ending at `end`, ignoring those further than the record cap
/// from the median. None while the newest record may still arrive, or with under half the records.
pub fn twap(
    env: &Env,
    oracle: &Address,
    p: &Params,
    asset: &Symbol,
    end: u64,
    window: u64,
) -> Option<i128> {
    let client = OracleClient::new(env, oracle);
    let res = client.resolution() as u64;
    let decimals = client.decimals();
    let asset = Asset::Other(asset.clone());
    let last_ts = (end / res) * res;
    let n = window.div_ceil(res).max(1);

    let mut sorted: Vec<i128> = Vec::new(env);
    for k in 0..n {
        match record(&client, &asset, last_ts - k * res, decimals) {
            Some(price) => {
                let (Ok(i) | Err(i)) = sorted.binary_search(price);
                sorted.insert(i, price);
            }
            None if k == 0 && env.ledger().timestamp() < last_ts + res => return None,
            None => {}
        }
    }

    let len = sorted.len();
    if u64::from(len) * 2 < n {
        return None;
    }
    let median = (sorted.get_unchecked((len - 1) / 2) + sorted.get_unchecked(len / 2)) / 2;

    let mut sum: i128 = 0;
    let mut count: i128 = 0;
    for price in sorted.iter() {
        if (price - median).abs() * BPS <= median * i128::from(p.record_cap_bps) {
            sum += price;
            count += 1;
        }
    }
    (count > 0).then(|| sum / count)
}

/// Price for a settlement with no usable TWAP. It does not depend on when the caller asks: the
/// first record within `stale_max` after `end`, else the last one before it.
pub fn fallback(
    env: &Env,
    oracle: &Address,
    asset: &Symbol,
    end: u64,
    stale_max: u64,
) -> Option<i128> {
    let client = OracleClient::new(env, oracle);
    let res = client.resolution() as u64;
    let decimals = client.decimals();
    let asset = Asset::Other(asset.clone());
    let steps = stale_max / res;

    let first = end.div_ceil(res);
    let after = (0..steps).map(|k| (first + k) * res);
    let before = (0..=steps).filter_map(|k| (end / res).checked_sub(k).map(|i| i * res));
    for ts in after.chain(before) {
        if let Some(price) = record(&client, &asset, ts, decimals) {
            return Some(price);
        }
    }

    // shortcut: once the oracle's history (about a day) is gone, the latest price is all that is
    // left, and refusing it would lock the reserve forever.
    if env.ledger().timestamp() < end + 86_400 {
        return None;
    }
    client
        .lastprice(&asset)
        .map(|data| to_7(data.price, decimals))
        .filter(|price| *price > 0)
}
