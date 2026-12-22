//! Mandate: capped, revocable pull payments for any Stellar token.
//!
//! A payer grants a payee the right to collect up to `cap` per `period`.
//!
//! - Fixed mandate (a subscription): each charge is exactly `cap`, at most one
//!   per period. Anyone may trigger a charge that is due, so a keeper can run
//!   the schedule without holding any key that matters.
//! - Variable mandate (a budget): the payee draws any amounts it likes, as
//!   long as the total inside the current period stays within `cap`. This is
//!   the shape of an agent's spending limit toward one merchant.
//!
//! Funds never rest in this contract. The payer keeps them in their own
//! account and gives this contract a token allowance, which `create` and
//! `renew` set in the same signature. Either side can cancel at any time.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, xdr::ToXdr, Address,
    BytesN, ContractExecutable, Env,
};

const DAY: u32 = 17_280;
const LEDGER_SECONDS: u64 = 5;
/// Longest stretch of storage rent one call pays for.
const KEEP_AT_MOST: u32 = 120 * DAY;
/// Ten years, so that adding a period to a date can never overflow.
const LONGEST_PERIOD: u64 = 10 * 365 * 86_400;

#[contracttype]
enum Key {
    Next,
    TillWasm,
    Mandate(u64),
    Till(Address),
    /// Payer and token: the ledger their shared allowance runs until.
    Until(Address, Address),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Mandate {
    pub payer: Address,
    pub payee: Address,
    pub token: Address,
    /// Most that can be collected in one period.
    pub cap: i128,
    /// Length of a period in seconds.
    pub period: u64,
    /// True for a subscription, false for a budget.
    pub fixed: bool,
    /// Fixed: when the next charge is due. Variable: start of the open period.
    pub mark: u64,
    /// Variable only: collected inside the open period.
    pub spent: i128,
    /// What is left of the allowance this mandate reserved.
    pub reserved: i128,
    /// Last ledger on which the approval for this mandate counts.
    pub approved_until: u32,
    /// Charges that worked, and their sum.
    pub pulls: u32,
    pub total: i128,
    /// Due charges that could not be collected since the last good one.
    pub misses: u32,
    pub active: bool,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotFound = 1,
    BadTerms = 2,
    NotActive = 3,
    NotDue = 4,
    OverCap = 5,
    NotAParty = 6,
    WrongKind = 7,
    AllowanceSpent = 8,
    TillExists = 9,
}

#[contractevent]
pub struct Created {
    #[topic]
    pub id: u64,
    #[topic]
    pub payee: Address,
    pub payer: Address,
    pub cap: i128,
    pub period: u64,
    pub fixed: bool,
}

#[contractevent]
pub struct Pulled {
    #[topic]
    pub id: u64,
    #[topic]
    pub payee: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Missed {
    #[topic]
    pub id: u64,
    #[topic]
    pub payee: Address,
    pub misses: u32,
}

#[contractevent]
pub struct Renewed {
    #[topic]
    pub id: u64,
    #[topic]
    pub payee: Address,
    pub reserved: i128,
}

#[contractevent]
pub struct Cancelled {
    #[topic]
    pub id: u64,
    #[topic]
    pub payee: Address,
    pub by: Address,
}

#[contractevent]
pub struct TillOpened {
    #[topic]
    pub merchant: Address,
    pub till: Address,
}

#[contract]
pub struct MandateContract;

#[contractimpl]
impl MandateContract {
    /// `till_wasm` is the installed code of the till contract that
    /// `open_till` deploys for each merchant.
    pub fn __constructor(env: Env, till_wasm: BytesN<32>) {
        env.storage().instance().set(&Key::TillWasm, &till_wasm);
    }

    /// The payer grants `payee` up to `cap` per `period` seconds, and in the
    /// same signature approves this contract for `cap * periods` of `token`.
    /// The approval lasts until ledger `approve_until`, which the network
    /// limits to about 180 days ahead. A fixed mandate takes its first charge
    /// right away, and is not created if that charge fails.
    pub fn create(
        env: Env,
        payer: Address,
        payee: Address,
        token: Address,
        cap: i128,
        period: u64,
        fixed: bool,
        periods: u32,
        approve_until: u32,
    ) -> Result<u64, Error> {
        payer.require_auth();
        if cap <= 0
            || period == 0
            || period > LONGEST_PERIOD
            || periods == 0
            || payer == payee
            || approve_until < env.ledger().sequence()
        {
            return Err(Error::BadTerms);
        }
        let reserved = cap.checked_mul(periods as i128).ok_or(Error::BadTerms)?;
        add_allowance(&env, &token, &payer, reserved, approve_until);

        let id: u64 = env.storage().instance().get(&Key::Next).unwrap_or(1);
        env.storage().instance().set(&Key::Next, &(id + 1));
        let mut m = Mandate {
            payer: payer.clone(),
            payee: payee.clone(),
            token,
            cap,
            period,
            fixed,
            mark: env.ledger().timestamp(),
            spent: 0,
            reserved,
            approved_until: approve_until,
            pulls: 0,
            total: 0,
            misses: 0,
            active: true,
        };
        Created {
            id,
            payee,
            payer,
            cap,
            period,
            fixed,
        }
        .publish(&env);
        if fixed {
            // Not a `try`: a sign-up that cannot pay fails as a whole, with the
            // token's own reason, and leaves no mandate or approval behind.
            pull(&env, &m, cap);
            m.mark += period;
            collected(&env, id, &mut m, cap);
        }
        save(&env, id, &m);
        Ok(id)
    }

    /// Collect a subscription charge that is due. Open to anyone.
    /// Returns false, and records a miss, when the payer's balance or
    /// allowance does not cover it.
    pub fn charge(env: Env, id: u64) -> Result<bool, Error> {
        let mut m = load(&env, id)?;
        if !m.fixed {
            return Err(Error::WrongKind);
        }
        if !m.active {
            return Err(Error::NotActive);
        }
        if env.ledger().timestamp() < m.mark {
            return Err(Error::NotDue);
        }
        let paid = collect_fixed(&env, id, &mut m);
        save(&env, id, &m);
        Ok(paid)
    }

    /// The payee draws `amount` from a budget, within the cap of the open
    /// period.
    pub fn draw(env: Env, id: u64, amount: i128) -> Result<(), Error> {
        let mut m = load(&env, id)?;
        if m.fixed {
            return Err(Error::WrongKind);
        }
        if !m.active {
            return Err(Error::NotActive);
        }
        m.payee.require_auth();
        let now = env.ledger().timestamp();
        if now >= m.mark + m.period {
            // Open a new period, aligned to the first one.
            m.mark += (now - m.mark) / m.period * m.period;
            m.spent = 0;
        }
        if amount <= 0 || amount > m.cap - m.spent {
            return Err(Error::OverCap);
        }
        if amount > approved(&env, &m) {
            return Err(Error::AllowanceSpent);
        }
        pull(&env, &m, amount);
        m.spent += amount;
        collected(&env, id, &mut m, amount);
        save(&env, id, &m);
        Ok(())
    }

    /// The payer extends the mandate by approving `periods` more periods.
    /// Token approvals on Stellar last about 180 days at most, so a long
    /// running mandate is renewed from time to time.
    pub fn renew(env: Env, id: u64, periods: u32, approve_until: u32) -> Result<(), Error> {
        let mut m = load(&env, id)?;
        if !m.active {
            return Err(Error::NotActive);
        }
        m.payer.require_auth();
        let more = m.cap.checked_mul(periods as i128).ok_or(Error::BadTerms)?;
        if more <= 0 || approve_until < env.ledger().sequence() {
            return Err(Error::BadTerms);
        }
        add_allowance(&env, &m.token, &m.payer, more, approve_until);
        // What was left of an approval that ran out is gone, not carried over.
        m.reserved = approved(&env, &m) + more;
        m.approved_until = approve_until;
        // A renewal clears past misses, so keepers that gave up try again.
        m.misses = 0;
        Renewed {
            id,
            payee: m.payee.clone(),
            reserved: m.reserved,
        }
        .publish(&env);
        save(&env, id, &m);
        Ok(())
    }

    /// Either side ends the mandate. Nothing can be collected afterwards.
    pub fn cancel(env: Env, id: u64, by: Address) -> Result<(), Error> {
        let mut m = load(&env, id)?;
        if by != m.payer && by != m.payee {
            return Err(Error::NotAParty);
        }
        by.require_auth();
        if !m.active {
            return Err(Error::NotActive);
        }
        m.active = false;
        Cancelled {
            id,
            payee: m.payee.clone(),
            by,
        }
        .publish(&env);
        save(&env, id, &m);
        Ok(())
    }

    pub fn get(env: Env, id: u64) -> Result<Mandate, Error> {
        load(&env, id)
    }

    /// Number of mandates created so far. Ids run from 1 to this number.
    pub fn count(env: Env) -> u64 {
        env.storage().instance().get(&Key::Next).unwrap_or(1) - 1
    }

    /// Deploy the merchant's own till, the contract that receives one-off
    /// invoice payments on per-invoice deposit addresses.
    pub fn open_till(env: Env, merchant: Address) -> Result<Address, Error> {
        merchant.require_auth();
        let key = Key::Till(merchant.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::TillExists);
        }
        let wasm: BytesN<32> = env.storage().instance().get(&Key::TillWasm).unwrap();
        // The salt must not depend on the ledger: the address is fixed at
        // simulation and has to be the same at execution.
        let salt: BytesN<32> = env.crypto().sha256(&merchant.clone().to_xdr(&env)).into();
        let till = env
            .deployer()
            .with_current_contract(salt)
            .deploy_contract(ContractExecutable::Wasm(wasm), (merchant.clone(),));
        env.storage().persistent().set(&key, &till);
        TillOpened {
            merchant,
            till: till.clone(),
        }
        .publish(&env);
        Ok(till)
    }

    pub fn till_of(env: Env, merchant: Address) -> Option<Address> {
        env.storage().persistent().get(&Key::Till(merchant))
    }
}

/// Try one subscription charge and move the due date on. A missed charge is
/// not collected later: the next attempt is one period after this one.
fn collect_fixed(env: &Env, id: u64, m: &mut Mandate) -> bool {
    let this = env.current_contract_address();
    let now = env.ledger().timestamp();
    let paid = approved(env, m) >= m.cap
        && matches!(
            token::TokenClient::new(env, &m.token)
                .try_transfer_from(&this, &m.payer, &m.payee, &m.cap),
            Ok(Ok(()))
        );
    m.mark += m.period;
    if m.mark <= now {
        m.mark = now + m.period;
    }
    if paid {
        collected(env, id, m, m.cap);
    } else {
        m.misses += 1;
        Missed {
            id,
            payee: m.payee.clone(),
            misses: m.misses,
        }
        .publish(env);
    }
    paid
}

/// What this mandate may still collect. Nothing once its own approval has run
/// out: the payer's allowance is shared by all their mandates for the token, so
/// a lapsed mandate would otherwise live on a newer one's approval.
fn approved(env: &Env, m: &Mandate) -> i128 {
    if env.ledger().sequence() > m.approved_until {
        0
    } else {
        m.reserved
    }
}

fn pull(env: &Env, m: &Mandate, amount: i128) {
    let this = env.current_contract_address();
    token::TokenClient::new(env, &m.token).transfer_from(&this, &m.payer, &m.payee, &amount);
}

/// Book `amount` that has just reached the payee.
fn collected(env: &Env, id: u64, m: &mut Mandate, amount: i128) {
    m.reserved -= amount;
    m.pulls += 1;
    m.total += amount;
    m.misses = 0;
    Pulled {
        id,
        payee: m.payee.clone(),
        amount,
    }
    .publish(env);
}

/// Raise the payer's allowance to this contract by `more`, valid until the
/// ledger the payer chose and signed, or later when another of their mandates
/// already runs longer: a token keeps one end date per payer. The payer's signature on the outer call
/// covers the approval, so the ledger must be an argument: a value computed
/// here would differ between simulation and execution and break that
/// signature.
fn add_allowance(env: &Env, token: &Address, payer: &Address, more: i128, until: u32) {
    let this = env.current_contract_address();
    let client = token::TokenClient::new(env, token);
    let total = client.allowance(payer, &this) + more;
    let key = Key::Until(payer.clone(), token.clone());
    let until = until.max(env.storage().persistent().get(&key).unwrap_or(0));
    client.approve(payer, &this, &total, &until);
    env.storage().persistent().set(&key, &until);
}

fn load(env: &Env, id: u64) -> Result<Mandate, Error> {
    env.storage()
        .persistent()
        .get(&Key::Mandate(id))
        .ok_or(Error::NotFound)
}

/// Store the mandate and pay its rent until a day past the next period, no
/// further. An entry that does get archived is not lost: the next transaction
/// that touches it restores it. The rent of the contract itself is left to
/// whoever runs it, because it is far more than one customer should pay.
fn save(env: &Env, id: u64, m: &Mandate) {
    let key = Key::Mandate(id);
    env.storage().persistent().set(&key, m);
    let period = (m.period / LEDGER_SECONDS).min((KEEP_AT_MOST - DAY) as u64) as u32;
    let keep = period + DAY;
    env.storage().persistent().extend_ttl(&key, keep / 2, keep);
}

#[cfg(test)]
mod test;
