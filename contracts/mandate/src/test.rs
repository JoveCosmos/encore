use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Env,
};

const MONTH: u64 = 30 * 86_400;
const UNTIL: u32 = 1_000;

struct World<'a> {
    env: Env,
    contract: MandateContractClient<'a>,
    token: Address,
    balances: TokenClient<'a>,
    payer: Address,
    payee: Address,
}

fn world<'a>() -> World<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_000_000);
    let issuer = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(issuer).address();
    let id = env.register(MandateContract, (BytesN::from_array(&env, &[0u8; 32]),));
    let payer = Address::generate(&env);
    let payee = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&payer, &1_000);
    World {
        contract: MandateContractClient::new(&env, &id),
        balances: TokenClient::new(&env, &token),
        env,
        token,
        payer,
        payee,
    }
}

fn pass(env: &Env, seconds: u64) {
    env.ledger().with_mut(|l| l.timestamp += seconds);
}

#[test]
fn subscription_charges_once_per_period() {
    let w = world();
    let id = w.contract.create(
        &w.payer, &w.payee, &w.token, &100, &MONTH, &true, &3, &UNTIL,
    );
    // The first charge is taken at sign-up.
    assert_eq!(w.balances.balance(&w.payee), 100);

    assert_eq!(w.contract.try_charge(&id), Err(Ok(Error::NotDue)));
    pass(&w.env, MONTH);
    assert_eq!(w.contract.charge(&id), true);
    assert_eq!(w.contract.try_charge(&id), Err(Ok(Error::NotDue)));
    assert_eq!(w.balances.balance(&w.payee), 200);

    let m = w.contract.get(&id);
    assert_eq!((m.pulls, m.total, m.reserved), (2, 200, 100));
}

#[test]
fn subscription_stops_when_the_approved_periods_run_out() {
    let w = world();
    let id = w.contract.create(
        &w.payer, &w.payee, &w.token, &100, &MONTH, &true, &2, &UNTIL,
    );
    pass(&w.env, MONTH);
    assert_eq!(w.contract.charge(&id), true);
    pass(&w.env, MONTH);
    assert_eq!(w.contract.charge(&id), false);
    assert_eq!(w.contract.get(&id).misses, 1);
    assert_eq!(w.balances.balance(&w.payee), 200);

    w.contract.renew(&id, &1, &UNTIL);
    assert_eq!(w.contract.get(&id).misses, 0);
    pass(&w.env, MONTH);
    assert_eq!(w.contract.charge(&id), true);
    assert_eq!(w.contract.get(&id).misses, 0);
    assert_eq!(w.balances.balance(&w.payee), 300);
}

#[test]
fn missed_periods_are_not_collected_later() {
    let w = world();
    let id = w.contract.create(
        &w.payer, &w.payee, &w.token, &100, &MONTH, &true, &6, &UNTIL,
    );
    pass(&w.env, 4 * MONTH);
    assert_eq!(w.contract.charge(&id), true);
    assert_eq!(w.contract.try_charge(&id), Err(Ok(Error::NotDue)));
    assert_eq!(w.balances.balance(&w.payee), 200);
}

#[test]
fn an_empty_payer_is_a_miss_not_a_failure() {
    let w = world();
    let id = w.contract.create(
        &w.payer, &w.payee, &w.token, &100, &MONTH, &true, &6, &UNTIL,
    );
    let elsewhere = Address::generate(&w.env);
    w.balances.transfer(&w.payer, &elsewhere, &900);
    pass(&w.env, MONTH);
    assert_eq!(w.contract.charge(&id), false);
    assert_eq!(w.contract.get(&id).misses, 1);
    assert_eq!(w.contract.get(&id).reserved, 500);
}

#[test]
fn budget_holds_the_cap_inside_a_period() {
    let w = world();
    let id = w.contract.create(
        &w.payer, &w.payee, &w.token, &50, &86_400, &false, &4, &UNTIL,
    );
    // A budget takes nothing at creation.
    assert_eq!(w.balances.balance(&w.payee), 0);

    w.contract.draw(&id, &30);
    w.contract.draw(&id, &20);
    assert_eq!(w.contract.try_draw(&id, &1), Err(Ok(Error::OverCap)));
    pass(&w.env, 86_400);
    w.contract.draw(&id, &50);
    assert_eq!(w.balances.balance(&w.payee), 100);
    assert_eq!(w.contract.try_charge(&id), Err(Ok(Error::WrongKind)));
}

#[test]
fn either_side_can_cancel_and_nobody_else() {
    let w = world();
    let id = w.contract.create(
        &w.payer, &w.payee, &w.token, &100, &MONTH, &true, &6, &UNTIL,
    );
    let stranger = Address::generate(&w.env);
    assert_eq!(
        w.contract.try_cancel(&id, &stranger),
        Err(Ok(Error::NotAParty))
    );
    w.contract.cancel(&id, &w.payer);
    pass(&w.env, MONTH);
    assert_eq!(w.contract.try_charge(&id), Err(Ok(Error::NotActive)));
    assert_eq!(
        w.contract.try_renew(&id, &1, &UNTIL),
        Err(Ok(Error::NotActive))
    );
    assert_eq!(w.balances.balance(&w.payee), 100);
}

#[test]
fn two_mandates_of_one_payer_share_the_allowance_fairly() {
    let w = world();
    let other = Address::generate(&w.env);
    let a = w.contract.create(
        &w.payer, &w.payee, &w.token, &100, &MONTH, &true, &1, &UNTIL,
    );
    let b = w
        .contract
        .create(&w.payer, &other, &w.token, &10, &86_400, &false, &5, &UNTIL);
    // Mandate a has used its one approved period, so it cannot eat into b's.
    pass(&w.env, MONTH);
    assert_eq!(w.contract.charge(&a), false);
    w.contract.draw(&b, &10);
    assert_eq!(w.balances.balance(&other), 10);
    assert_eq!(w.contract.count(), 2);
}

#[test]
fn bad_terms_are_refused() {
    let w = world();
    let r = w
        .contract
        .try_create(&w.payer, &w.payee, &w.token, &0, &MONTH, &true, &3, &UNTIL);
    assert_eq!(r, Err(Ok(Error::BadTerms)));
    let r = w
        .contract
        .try_create(&w.payer, &w.payer, &w.token, &5, &MONTH, &true, &3, &UNTIL);
    assert_eq!(r, Err(Ok(Error::BadTerms)));
    let r = w.contract.try_create(
        &w.payer,
        &w.payee,
        &w.token,
        &5,
        &u64::MAX,
        &false,
        &3,
        &UNTIL,
    );
    assert_eq!(r, Err(Ok(Error::BadTerms)));
    let r = w.contract.try_create(
        &w.payer,
        &w.payee,
        &w.token,
        &i128::MAX,
        &MONTH,
        &false,
        &2,
        &UNTIL,
    );
    assert_eq!(r, Err(Ok(Error::BadTerms)));
}

#[test]
fn a_sign_up_that_cannot_pay_leaves_nothing_behind() {
    let w = world();
    let r = w.contract.try_create(
        &w.payer, &w.payee, &w.token, &1_001, &MONTH, &true, &3, &UNTIL,
    );
    assert!(r.is_err());
    assert_eq!(w.contract.count(), 0);
    assert_eq!(w.balances.allowance(&w.payer, &w.contract.address), 0);
    assert_eq!(w.balances.balance(&w.payer), 1_000);
}

#[test]
fn a_lapsed_mandate_cannot_live_on_a_newer_approval() {
    let w = world();
    let other = Address::generate(&w.env);
    let a = w.contract.create(
        &w.payer, &w.payee, &w.token, &100, &MONTH, &true, &6, &UNTIL,
    );
    let lapsed_budget = w.contract.create(
        &w.payer, &w.payee, &w.token, &10, &86_400, &false, &6, &UNTIL,
    );
    pass(&w.env, MONTH);
    w.env.ledger().with_mut(|l| l.sequence_number = UNTIL + 1);
    let later = UNTIL + 1_000;
    let b = w
        .contract
        .create(&w.payer, &other, &w.token, &50, &86_400, &false, &3, &later);
    assert_eq!(w.contract.charge(&a), false);
    assert_eq!(
        w.contract.try_draw(&lapsed_budget, &1),
        Err(Ok(Error::AllowanceSpent))
    );
    assert_eq!(w.balances.balance(&w.payee), 100);
    w.contract.draw(&b, &50);

    // Renewing counts the new periods only, matched by the token's allowance.
    w.contract.renew(&a, &2, &later);
    assert_eq!(w.contract.get(&a).reserved, 200);
    assert_eq!(
        w.balances.allowance(&w.payer, &w.contract.address),
        200 + 100
    );
    pass(&w.env, MONTH);
    assert_eq!(w.contract.charge(&a), true);
}

#[test]
fn a_shorter_approval_does_not_cut_an_older_one_short() {
    let w = world();
    let other = Address::generate(&w.env);
    let a = w.contract.create(
        &w.payer, &w.payee, &w.token, &100, &MONTH, &true, &6, &UNTIL,
    );
    let b = w
        .contract
        .create(&w.payer, &other, &w.token, &50, &86_400, &false, &3, &10);
    pass(&w.env, MONTH);
    w.env.ledger().with_mut(|l| l.sequence_number = 11);
    assert_eq!(w.contract.charge(&a), true);
    // The short one still ends when its own payer said it would.
    assert_eq!(w.contract.try_draw(&b, &1), Err(Ok(Error::AllowanceSpent)));
}

#[test]
fn a_late_charge_keeps_the_dates_and_a_long_gap_restarts_them() {
    let w = world();
    let start = w.env.ledger().timestamp();
    let id = w.contract.create(
        &w.payer, &w.payee, &w.token, &100, &MONTH, &true, &6, &UNTIL,
    );
    pass(&w.env, MONTH + MONTH / 2);
    w.contract.charge(&id);
    assert_eq!(w.contract.get(&id).mark, start + 2 * MONTH);
    pass(&w.env, 3 * MONTH);
    w.contract.charge(&id);
    let now = w.env.ledger().timestamp();
    assert_eq!(w.contract.get(&id).mark, now + MONTH);
}

#[test]
fn a_budget_period_starts_on_the_grid_of_the_first() {
    let w = world();
    let start = w.env.ledger().timestamp();
    let id = w
        .contract
        .create(&w.payer, &w.payee, &w.token, &50, &100, &false, &9, &UNTIL);
    for bad in [0, -5, 51, i128::MAX, i128::MIN] {
        assert_eq!(w.contract.try_draw(&id, &bad), Err(Ok(Error::OverCap)));
    }
    pass(&w.env, 350);
    w.contract.draw(&id, &50);
    assert_eq!(w.contract.get(&id).mark, start + 300);
    pass(&w.env, 49);
    assert_eq!(w.contract.try_draw(&id, &1), Err(Ok(Error::OverCap)));
    pass(&w.env, 1);
    w.contract.draw(&id, &1);
}

#[test]
fn each_call_needs_the_right_signature() {
    let w = world();
    let sub = w.contract.create(
        &w.payer, &w.payee, &w.token, &100, &MONTH, &true, &2, &UNTIL,
    );
    let budget = w.contract.create(
        &w.payer, &w.payee, &w.token, &50, &86_400, &false, &2, &UNTIL,
    );
    pass(&w.env, MONTH);
    // From here on nobody has signed anything.
    w.env.set_auths(&[]);
    assert!(w
        .contract
        .try_create(&w.payer, &w.payee, &w.token, &1, &MONTH, &true, &1, &UNTIL)
        .is_err());
    assert!(w.contract.try_draw(&budget, &1).is_err());
    assert!(w.contract.try_renew(&sub, &1, &UNTIL).is_err());
    assert!(w.contract.try_cancel(&sub, &w.payer).is_err());
    assert!(w.contract.try_cancel(&sub, &w.payee).is_err());
    assert!(w.contract.try_open_till(&w.payee).is_err());
    // Only a due charge is open to anyone, and it pays the payee.
    assert_eq!(w.contract.charge(&sub), true);
    assert_eq!(w.balances.balance(&w.payee), 200);
}

mod till_wasm {
    soroban_sdk::contractimport!(file = "testdata/till.wasm");
}

#[test]
fn a_merchant_opens_one_till_and_it_pays_only_them() {
    let env = Env::default();
    env.mock_all_auths();
    let hash = env.deployer().upload_contract_wasm(till_wasm::WASM);
    let id = env.register(MandateContract, (hash,));
    let contract = MandateContractClient::new(&env, &id);
    let merchant = Address::generate(&env);
    let issuer = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(issuer).address();

    let till = contract.open_till(&merchant);
    assert_eq!(contract.till_of(&merchant), Some(till.clone()));
    assert_eq!(
        contract.try_open_till(&merchant),
        Err(Ok(Error::TillExists))
    );

    StellarAssetClient::new(&env, &token).mint(&till, &75);
    assert_eq!(till_wasm::Client::new(&env, &till).sweep(&token), 75);
    assert_eq!(TokenClient::new(&env, &token).balance(&merchant), 75);
}
