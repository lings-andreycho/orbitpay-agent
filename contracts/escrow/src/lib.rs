#![no_std]
// OrbitPay escrow/metering contract (Soroban).
// STATUS: source included, NOT yet deployed — build env had no Rust/Stellar CLI.
// The running demo settles per-call payments directly on Stellar testnet via Horizon;
// this contract is the escrow upgrade path (deposit once, meter many calls).
use soroban_sdk::{contract, contractimpl, token, Address, Env};

#[contract]
pub struct OrbitPayEscrow;

#[contractimpl]
impl OrbitPayEscrow {
    /// Agent deposits `amount` of `token` into escrow.
    pub fn deposit(env: Env, agent: Address, token: Address, amount: i128) {
        agent.require_auth();
        token::Client::new(&env, &token).transfer(&agent, &env.current_contract_address(), &amount);
        let key = (agent.clone(), token);
        let bal: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        env.storage().persistent().set(&key, &(bal + amount));
    }
    /// Provider charges one API call against the agent's escrow balance.
    pub fn charge(env: Env, agent: Address, provider: Address, token: Address, amount: i128) {
        provider.require_auth();
        let key = (agent, token.clone());
        let bal: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        assert!(bal >= amount, "insufficient escrow");
        env.storage().persistent().set(&key, &(bal - amount));
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &provider, &amount);
    }
    pub fn balance(env: Env, agent: Address, token: Address) -> i128 {
        env.storage().persistent().get(&(agent, token)).unwrap_or(0)
    }
}
