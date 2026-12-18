//! Till: one merchant's deposit contract.
//!
//! Every invoice gets its own deposit address, a muxed address made of this
//! contract's id and the invoice number. A customer pays with a plain token
//! transfer from any wallet. The token's transfer event carries the invoice
//! number, so the payment is matched without a memo.
//!
//! The till never holds funds for anyone but its owner: `sweep` can be called
//! by anyone and always sends the whole balance to the owner.
#![no_std]

use soroban_sdk::{contract, contractevent, contractimpl, contracttype, token, Address, Env};

#[contracttype]
enum Key {
    Owner,
}

#[contractevent]
pub struct Swept {
    #[topic]
    pub token: Address,
    pub amount: i128,
}

const DAY: u32 = 17_280;

#[contract]
pub struct Till;

#[contractimpl]
impl Till {
    pub fn __constructor(env: Env, owner: Address) {
        env.storage().instance().set(&Key::Owner, &owner);
    }

    /// The merchant that receives everything this till collects.
    pub fn owner(env: Env) -> Address {
        env.storage().instance().get(&Key::Owner).unwrap()
    }

    /// Send the till's whole balance of `token` to the owner. Open to anyone,
    /// since the only possible destination is the owner.
    pub fn sweep(env: Env, token: Address) -> i128 {
        let owner = Self::owner(env.clone());
        let this = env.current_contract_address();
        let client = token::TokenClient::new(&env, &token);
        let amount = client.balance(&this);
        if amount > 0 {
            client.transfer(&this, &owner, &amount);
            Swept { token, amount }.publish(&env);
        }
        env.storage().instance().extend_ttl(30 * DAY, 120 * DAY);
        amount
    }
}

#[cfg(test)]
mod test;
