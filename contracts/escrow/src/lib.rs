#![no_std]
// OrbitPay escrow/metering contract (Soroban).
// STATUS: deployed on Stellar testnet:
//   CDCLHG5Z7CY46RLOSTLIOSTXLS2LHW4U6MTHNYZS6V6VI7M5QX5QHEBD
// Smoke-tested: deposit 1 XLM, charge 0.1 XLM, balance 0.9 XLM (see README).
// The HTTP demo settles per-call payments directly via Horizon;
// this contract is the deposit-once/meter-many path.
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
