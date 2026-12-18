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
}

mod till_wasm {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/till.wasm");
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
