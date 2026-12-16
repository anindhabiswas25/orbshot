//! Rules v2: fixed little-endian encoding, hash and the single launch profile
//! (PRD §1.1, §3). `rules_hash = SHA256("orbshot:rules:v2" || encoded)`.
//! Field offsets are frozen; append only within `reserved`.

use crate::{
    math, Sha256, SpecError, BETA_MAX_SEATS, ENTRY_LAMPORTS, EXTRA_UNIT_LAMPORTS, MAX_EXTRAS,
    MAX_MARKET_SHOTS, MAX_SEATS, MIN_PLAYERS,
};

pub const RULES_DOMAIN: &[u8] = b"orbshot:rules:v2";
pub const MAX_ASSETS: usize = 8;
pub const MIN_ASSETS: usize = 3;
pub const ASSET_LEN: usize = 23;
pub const RULES_LEN: usize = 288;
/// Rules-level code for Pyth Pro fixed_rate@200ms.
pub const CHANNEL_FIXED_RATE_200MS: u8 = 1;
pub const SETTLEMENT_POLICY_V1: u16 = 1;
pub const QUEUE_POLICY_V1: u16 = 1;
/// Beta queue: oldest-ready ordering, one waiting seat reserved under contention.
pub const QUEUE_POLICY_V2: u16 = 2;
/// Private-beta rules version (ORB-ENG-004 v2.0 + mainnet-beta directive).
pub const RULES_VERSION_BETA: u32 = 3;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Asset {
    pub asset_id: u16,
    pub ticker: [u8; 8],
    pub lazer_feed_id: u32,
    pub exponent: i8,
    pub cell_step_ppb: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RulesV2 {
    pub version: u32,
    pub entry_lamports: u64,
    pub min_players: u8,
    pub max_players: u8,
    pub max_market_shots: u8,
    pub max_extras: u8,
    pub offer_s: u16,
    pub prep_timeout_s: u16,
    pub start_lead_s: u16,
    pub prediction_s: u16,
    pub suspense_s: u16,
    pub settlement_window_s: u32,
    pub extra_unit_lamports: u64,
    pub setup_cap_max: u64,
    pub admission_min_slots: u64,
    pub deploy_guard_slots: u64,
    pub channel: u8,
    pub max_conf_bps: u16,
    pub max_staleness_us: u64,
    pub max_price_mantissa: u64,
    pub max_abs_return_ppb: u64,
    pub settlement_policy: u16,
    pub mining_policy: u16,
    pub queue_policy: u16,
    pub map_version: u8,
    pub asset_count: u8,
    pub assets: [Asset; MAX_ASSETS],
}

struct W<'a> {
    b: &'a mut [u8; RULES_LEN],
    o: usize,
}
impl W<'_> {
    fn put(&mut self, v: &[u8]) {
        self.b[self.o..self.o + v.len()].copy_from_slice(v);
        self.o += v.len();
    }
}
struct Rd<'a> {
    b: &'a [u8],
    o: usize,
}
impl Rd<'_> {
    fn take<const N: usize>(&mut self) -> [u8; N] {
        let mut a = [0u8; N];
        a.copy_from_slice(&self.b[self.o..self.o + N]);
        self.o += N;
        a
    }
    fn u8(&mut self) -> u8 {
        self.take::<1>()[0]
    }
    fn u16(&mut self) -> u16 {
        u16::from_le_bytes(self.take())
    }
    fn u32(&mut self) -> u32 {
        u32::from_le_bytes(self.take())
    }
    fn u64(&mut self) -> u64 {
        u64::from_le_bytes(self.take())
    }
}

impl RulesV2 {
    pub fn encode(&self) -> [u8; RULES_LEN] {
        let mut b = [0u8; RULES_LEN];
        let mut w = W { b: &mut b, o: 0 };
        w.put(&self.version.to_le_bytes());
        w.put(&self.entry_lamports.to_le_bytes());
        w.put(&[
            self.min_players,
            self.max_players,
            self.max_market_shots,
            self.max_extras,
        ]);
        for v in [
            self.offer_s,
            self.prep_timeout_s,
            self.start_lead_s,
            self.prediction_s,
            self.suspense_s,
        ] {
            w.put(&v.to_le_bytes());
        }
        w.put(&self.settlement_window_s.to_le_bytes());
        for v in [
            self.extra_unit_lamports,
            self.setup_cap_max,
            self.admission_min_slots,
            self.deploy_guard_slots,
        ] {
            w.put(&v.to_le_bytes());
        }
        w.put(&[self.channel]);
        w.put(&self.max_conf_bps.to_le_bytes());
        for v in [
            self.max_staleness_us,
            self.max_price_mantissa,
            self.max_abs_return_ppb,
        ] {
            w.put(&v.to_le_bytes());
        }
        for v in [
            self.settlement_policy,
            self.mining_policy,
            self.queue_policy,
        ] {
            w.put(&v.to_le_bytes());
        }
        w.put(&[self.map_version, self.asset_count]);
        for a in &self.assets {
            w.put(&a.asset_id.to_le_bytes());
            w.put(&a.ticker);
            w.put(&a.lazer_feed_id.to_le_bytes());
            w.put(&[a.exponent as u8]);
            w.put(&a.cell_step_ppb.to_le_bytes());
        }
        debug_assert!(w.o <= RULES_LEN);
        b
    }

    pub fn decode(b: &[u8]) -> Result<Self, SpecError> {
        if b.len() != RULES_LEN {
            return Err(SpecError::InvalidRules);
        }
        let mut r = Rd { b, o: 0 };
        let mut s = RulesV2 {
            version: r.u32(),
            entry_lamports: r.u64(),
            min_players: r.u8(),
            max_players: r.u8(),
            max_market_shots: r.u8(),
            max_extras: r.u8(),
            offer_s: r.u16(),
            prep_timeout_s: r.u16(),
            start_lead_s: r.u16(),
            prediction_s: r.u16(),
            suspense_s: r.u16(),
            settlement_window_s: r.u32(),
            extra_unit_lamports: r.u64(),
            setup_cap_max: r.u64(),
            admission_min_slots: r.u64(),
            deploy_guard_slots: r.u64(),
            channel: r.u8(),
            max_conf_bps: r.u16(),
            max_staleness_us: r.u64(),
            max_price_mantissa: r.u64(),
            max_abs_return_ppb: r.u64(),
            settlement_policy: r.u16(),
            mining_policy: r.u16(),
            queue_policy: r.u16(),
            map_version: r.u8(),
            asset_count: r.u8(),
            assets: [Asset::default(); MAX_ASSETS],
        };
        for a in s.assets.iter_mut() {
            a.asset_id = r.u16();
            a.ticker = r.take();
            a.lazer_feed_id = r.u32();
            a.exponent = r.u8() as i8;
            a.cell_step_ppb = r.u64();
        }
        if b[r.o..].iter().any(|&x| x != 0) {
            return Err(SpecError::InvalidRules);
        }
        Ok(s)
    }

    pub fn hash<H: Sha256>(&self) -> [u8; 32] {
        H::hashv(&[RULES_DOMAIN, &self.encode()])
    }

    pub fn assets(&self) -> &[Asset] {
        &self.assets[..(self.asset_count as usize).min(MAX_ASSETS)]
    }

    pub fn asset(&self, id: u16) -> Option<&Asset> {
        self.assets().iter().find(|a| a.asset_id == id)
    }

    /// The only profile the launch program accepts. Timing and fee values are
    /// fixed; operational bounds must be present and coherent.
    pub fn validate_launch_profile(&self) -> Result<(), SpecError> {
        let n = self.asset_count as usize;
        let ok = self.version == RULES_VERSION_BETA
            && self.entry_lamports == ENTRY_LAMPORTS
            && self.min_players == MIN_PLAYERS
            && (MIN_PLAYERS..=MAX_SEATS).contains(&self.max_players)
            && self.max_market_shots as usize == MAX_MARKET_SHOTS
            && self.max_extras as usize == MAX_EXTRAS
            && self.offer_s == 15
            && self.prediction_s == 12
            && self.suspense_s == 6
            && self.prep_timeout_s > 0
            && self.start_lead_s > 0
            && self.start_lead_s < self.prep_timeout_s
            && self.settlement_window_s > 0
            && self.extra_unit_lamports == EXTRA_UNIT_LAMPORTS
            && self.setup_cap_max > 0
            && self.setup_cap_max <= crate::package::MAX_APPROVED_SETUP_LAMPORTS
            && self.deploy_guard_slots > 0
            && self.admission_min_slots > self.deploy_guard_slots
            && self.channel == CHANNEL_FIXED_RATE_200MS
            && self.max_staleness_us > 0
            && (1..=10_000).contains(&self.max_conf_bps)
            && self.max_price_mantissa > 0
            && self.max_price_mantissa <= math::MAX_PRICE as u64
            && self.max_abs_return_ppb > 0
            && self.max_abs_return_ppb <= math::R as u64
            && self.settlement_policy == SETTLEMENT_POLICY_V1
            && self.mining_policy == crate::package::MINING_POLICY_SHARED_BUDGET_V1
            && self.queue_policy == QUEUE_POLICY_V2
            && self.map_version == crate::map::MAP_VERSION
            && (MIN_ASSETS..=MAX_ASSETS).contains(&n);
        if !ok {
            return Err(SpecError::InvalidRules);
        }
        if self.assets[n..].iter().any(|a| *a != Asset::default()) {
            return Err(SpecError::InvalidRules);
        }
        for (i, a) in self.assets().iter().enumerate() {
            if !(-12..=0).contains(&a.exponent)
                || a.ticker.iter().all(|&b| b == 0)
                || a.lazer_feed_id == 0
            {
                return Err(SpecError::InvalidRules);
            }
            if !(math::MIN_STEP_PPB..=math::MAX_STEP_PPB).contains(&a.cell_step_ppb) {
                return Err(SpecError::InvalidStep);
            }
            if i > 0 && self.assets[i - 1].asset_id >= a.asset_id {
                return Err(SpecError::InvalidRules);
            }
            if self.assets[..i]
                .iter()
                .any(|p| p.lazer_feed_id == a.lazer_feed_id)
            {
                return Err(SpecError::InvalidRules);
            }
        }
        Ok(())
    }
}

/// Private-beta profile (rules v3): 2–5 seats. Used by tests and fixtures. Asset feed IDs and
/// steps come from the six certified devnet profiles (ORB-ENG-002); they must
/// be reverified for the target cluster before publishing.
pub fn launch_profile_example() -> RulesV2 {
    let asset = |id: u16, t: &[u8], feed: u32, step: u64| {
        let mut ticker = [0u8; 8];
        ticker[..t.len()].copy_from_slice(t);
        Asset {
            asset_id: id,
            ticker,
            lazer_feed_id: feed,
            exponent: -8,
            cell_step_ppb: step,
        }
    };
    let mut assets = [Asset::default(); MAX_ASSETS];
    let list = [
        asset(1, b"BTC", 1, 400_000),
        asset(2, b"ETH", 2, 500_000),
        asset(3, b"SOL", 6, 700_000),
        asset(4, b"DOGE", 13, 900_000),
        asset(5, b"XRP", 14, 800_000),
        asset(6, b"BNB", 15, 500_000),
    ];
    assets[..list.len()].copy_from_slice(&list);
    RulesV2 {
        version: RULES_VERSION_BETA,
        entry_lamports: ENTRY_LAMPORTS,
        min_players: MIN_PLAYERS,
        max_players: BETA_MAX_SEATS,
        max_market_shots: MAX_MARKET_SHOTS as u8,
        max_extras: MAX_EXTRAS as u8,
        offer_s: 15,
        prep_timeout_s: 60,
        start_lead_s: 8,
        prediction_s: 12,
        suspense_s: 6,
        settlement_window_s: 120,
        extra_unit_lamports: EXTRA_UNIT_LAMPORTS,
        setup_cap_max: crate::package::MAX_APPROVED_SETUP_LAMPORTS,
        admission_min_slots: 150,
        deploy_guard_slots: 8,
        channel: CHANNEL_FIXED_RATE_200MS,
        max_conf_bps: 100,
        max_staleness_us: 2_000_000,
        max_price_mantissa: 1_000_000_000_000_000,
        max_abs_return_ppb: 100_000_000,
        settlement_policy: SETTLEMENT_POLICY_V1,
        mining_policy: crate::package::MINING_POLICY_SHARED_BUDGET_V1,
        queue_policy: QUEUE_POLICY_V2,
        map_version: crate::map::MAP_VERSION,
        asset_count: list.len() as u8,
        assets,
    }
}

/// Isolated non-beta configuration: the same rules with the internal
/// capacity of 20 seats. Never published for the beta; used to prove the
/// program's capacity and that the beta profile rejects seat six.
pub fn capacity_profile_example() -> RulesV2 {
    RulesV2 {
        max_players: MAX_SEATS,
        ..launch_profile_example()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostSha;

    #[test]
    fn roundtrip_and_profile() {
        let r = launch_profile_example();
        r.validate_launch_profile().unwrap();
        let b = r.encode();
        assert_eq!(RulesV2::decode(&b).unwrap(), r);
        assert_ne!(r.hash::<HostSha>(), [0; 32]);
    }

    #[test]
    fn profile_is_enforced() {
        let base = launch_profile_example();
        capacity_profile_example()
            .validate_launch_profile()
            .unwrap();
        assert_eq!(base.max_players, 5);
        let bad: [fn(&mut RulesV2); 15] = [
            |r| r.entry_lamports = 50_000_000,
            |r| r.max_players = 21,
            |r| r.max_players = 1,
            |r| r.min_players = 3,
            |r| r.min_players = 1,
            |r| r.version = 2,
            |r| r.queue_policy = QUEUE_POLICY_V1,
            |r| r.prediction_s = 11,
            |r| r.offer_s = 10,
            |r| r.max_extras = 4,
            |r| r.extra_unit_lamports = 1,
            |r| r.assets.swap(0, 1),
            |r| r.deploy_guard_slots = r.admission_min_slots,
            |r| r.setup_cap_max = crate::package::MAX_APPROVED_SETUP_LAMPORTS + 1,
            |r| r.setup_cap_max = 0,
        ];
        for f in bad {
            let mut r = base;
            f(&mut r);
            assert!(r.validate_launch_profile().is_err());
        }
    }
}
