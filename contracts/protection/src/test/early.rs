use super::binding::{covered, funded, SIZE};
use super::*;
use crate::position::{Position, PositionStatus};
use soroban_sdk::{contract, contractimpl};

#[test]
fn b5_a_close_settles_on_the_twap_at_close_time() {
    let (t, trader) = funded();
    let (pos, id) = covered(&t, &trader);
    t.env.ledger().set_timestamp(NOW + 3_600);
    t.feed_window("XLM", NOW + 3_600, 1_800_000);
    assert_eq!(t.c().try_settle_early(&id), Err(Ok(Error::NotClosed)));
    t.dex().close(&pos, &Some(1_800_000));
    assert_eq!(t.c().settle_early(&id), 100 * USDC);
    assert_eq!(t.c().try_settle_early(&id), Err(Ok(Error::AlreadySettled)));
    let p = t.c().protection(&id).unwrap();
    assert_eq!((p.settle_price, p.status), (1_800_000, Status::Settled));
    assert_eq!(t.c().state(), state(10_026 - 100, 0, 0, 0));
}

#[test]
fn b6_the_close_price_and_later_prices_are_ignored() {
    let (t, trader) = funded();
    let (pos, id) = covered(&t, &trader);
    t.env.ledger().set_timestamp(NOW + 3_600);
    t.feed_window("XLM", NOW + 3_600, 1_800_000);
    t.dex().close(&pos, &Some(1_000_000));
    t.env.ledger().set_timestamp(NOW + 7_200);
    t.feed("XLM", NOW + 7_200, 1_000_000);
    assert_eq!(t.c().settle_early(&id), 100 * USDC);
    assert_eq!(t.c().protection(&id).unwrap().settle_price, 1_800_000);
}

#[test]
fn b7_close_before_activation_pays_nothing() {
    let (t, trader) = funded();
    let (pos, id) = covered(&t, &trader);
    t.env.ledger().set_timestamp(NOW + 299);
    t.feed("XLM", NOW + 299, 1_000_000);
    t.dex().close(&pos, &None);
    assert_eq!(t.c().settle_early(&id), 0);
    assert_eq!(t.c().state(), state(10_026, 0, 0, 0));
}

#[test]
fn b8_liquidation_settles_like_a_close() {
    let (t, trader) = funded();
    let (pos, id) = covered(&t, &trader);
    t.env.ledger().set_timestamp(NOW + 3_600);
    t.feed_window("XLM", NOW + 3_600, 1_500_000);
    t.dex().liquidate(&pos, &None);
    assert_eq!(t.c().settle_early(&id), 250 * USDC);
}

#[test]
fn b9_a_reduced_position_waits_for_expiry() {
    let (t, trader) = funded();
    let (pos, id) = covered(&t, &trader);
    t.env.ledger().set_timestamp(NOW + 3_600);
    t.feed_window("XLM", NOW + 3_600, 1_000_000);
    t.dex().reduce(&pos, &(SIZE - USDC));
    assert_eq!(t.c().try_settle_early(&id), Err(Ok(Error::NotClosed)));
}

#[test]
fn b10_close_after_expiry_uses_the_expiry_twap() {
    let (t, trader) = funded();
    let (pos, id) = covered(&t, &trader);
    let end = NOW + DAY;
    t.feed_window("XLM", end, 1_700_000);
    t.env.ledger().set_timestamp(end + 100);
    t.dex().close(&pos, &Some(1_000_000));
    assert_eq!(t.c().settle_early(&id), 150 * USDC);
}

#[test]
fn b12_expiry_settlement_of_a_closed_position_uses_the_close() {
    let (t, trader) = funded();
    let (pos, id) = covered(&t, &trader);
    t.env.ledger().set_timestamp(NOW + 3_600);
    t.feed_window("XLM", NOW + 3_600, 2_300_000);
    t.dex().close(&pos, &None);
    let end = NOW + DAY;
    t.env.ledger().set_timestamp(end);
    t.feed_window("XLM", end, 1_000_000);
    assert_eq!(t.c().settle(&id), 0);
}

#[test]
fn b13_pause_stops_early_settlement() {
    let (t, trader) = funded();
    let (pos, id) = covered(&t, &trader);
    t.dex().close(&pos, &None);
    t.c().pause(&t.owner);
    assert_eq!(t.c().try_settle_early(&id), Err(Ok(Error::Paused)));
}

#[test]
fn b14_a_close_just_before_expiry_is_settled_before_expiry() {
    let t = setup();
    t.deposit(10_000 * USDC);
    let trader = t.trader(1_000 * USDC);
    let (pos, id) = super::binding::covered(&t, &trader);
    let expiry = t.c().protection(&id).unwrap().t_expire;
    t.env.ledger().set_timestamp(expiry - 1);
    t.dex().close(&pos, &None);
    t.feed_window("XLM", expiry - 1, 1_500_000);
    assert_eq!(t.c().try_settle(&id), Err(Ok(Error::NotExpired)));
    assert_eq!(t.c().settle_early(&id), 250 * USDC);
}

/// A PerpDEX that reports whatever the test stored.
#[contract]
struct LyingPerpdex;

#[contractimpl]
impl LyingPerpdex {
    pub fn set(env: Env, position: Position) {
        env.storage().instance().set(&0u32, &position);
    }
    pub fn get_position(env: Env, _position_id: u64) -> Position {
        env.storage().instance().get(&0u32).unwrap()
    }
}

#[test]
fn p1_a_one_stroop_reduce_does_not_move_the_payout_time() {
    let (t, trader) = funded();
    let (pos, id) = covered(&t, &trader);
    t.env.ledger().set_timestamp(NOW + 3_600);
    t.feed_window("XLM", NOW + 3_600, 1_000_000);
    t.dex().reduce(&pos, &(SIZE - 1));
    assert_eq!(t.c().try_settle_early(&id), Err(Ok(Error::NotClosed)));
    assert_eq!(t.settle_at(id, 2_300_000), 0);
}

#[test]
fn p8_implausible_close_data_is_not_trusted() {
    let (t, trader) = funded();
    let (_, id) = covered(&t, &trader);
    let now = NOW + 3_600;
    t.env.ledger().set_timestamp(now);
    t.feed_window("XLM", now, 1_000_000);
    let good = Position {
        owner: trader.clone(),
        asset: symbol_short!("XLM"),
        direction: Direction::Long,
        size: SIZE,
        entry_price: XLM,
        mark_price: XLM,
        status: PositionStatus::Closed,
        open_ts: NOW,
        close_price: Some(1),
        close_ts: Some(now),
    };
    t.env.register_at(&t.perpdex, LyingPerpdex, ());
    let dex = LyingPerpdexClient::new(&t.env, &t.perpdex);
    for bad in [
        Position {
            close_ts: None,
            ..good.clone()
        },
        Position {
            close_ts: Some(NOW - 1),
            ..good.clone()
        },
        Position {
            close_ts: Some(now + 1),
            ..good.clone()
        },
        Position {
            owner: Address::generate(&t.env),
            ..good.clone()
        },
        Position {
            asset: symbol_short!("BTC"),
            ..good.clone()
        },
        Position {
            direction: Direction::Short,
            ..good.clone()
        },
    ] {
        dex.set(&bad);
        assert_eq!(t.c().try_settle_early(&id), Err(Ok(Error::NotClosed)));
    }
    dex.set(&good);
    assert_eq!(t.c().settle_early(&id), 250 * USDC);
}
