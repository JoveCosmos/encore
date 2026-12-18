use super::*;
use soroban_sdk::{testutils::Address as _, token::StellarAssetClient, Env};

#[test]
fn sweep_sends_everything_to_the_owner() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let issuer = Address::generate(&env);
    let asset = env.register_stellar_asset_contract_v2(issuer);
    let token = asset.address();
    let till_id = env.register(Till, (owner.clone(),));
    let till = TillClient::new(&env, &till_id);

    StellarAssetClient::new(&env, &token).mint(&till_id, &250);
    assert_eq!(till.owner(), owner);
    assert_eq!(till.sweep(&token), 250);

    let balances = token::TokenClient::new(&env, &token);
    assert_eq!(balances.balance(&owner), 250);
    assert_eq!(balances.balance(&till_id), 0);
    assert_eq!(till.sweep(&token), 0);
}
