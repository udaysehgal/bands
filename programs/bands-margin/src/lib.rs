//! bands-margin: leverage on Bands range positions.
//!
//! A lending pool lends test USDC; a position PDA buys YES on up to two pm-AMM range legs.
//! Liquidation needs no oracle: `liquidate` sells the legs through pm-AMM and then checks
//! the real proceeds. A healthy position makes the whole transaction revert.
//! Every position must be wound down `close_buffer` seconds before its market ends,
//! because pm-AMM liquidity shrinks to zero at expiry.

use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, system_program,
    sysvar::Sysvar,
};

#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process_instruction);

pub const PM_AMM: Pubkey = pubkey!("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
pub const TOKEN_PROGRAM: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const SWAP_DISC: [u8; 8] = [248, 198, 158, 145, 225, 117, 135, 200];
const USDC_TO_YES: u8 = 0;
const YES_TO_USDC: u8 = 2;
const MAX_LEGS: usize = 2;
const LIQ_FEE_BPS: u64 = 100; // 1% of proceeds to whoever liquidates

#[derive(BorshSerialize, BorshDeserialize, Debug)]
pub enum MarginIx {
    InitPool { max_lev_bps: u16, maint_bps: u16, close_buffer: u32, rate_bps_per_hour: u16 },
    Deposit { amount: u64 },
    Withdraw { shares: u64 },
    Open { nonce: u64, margin: u64, borrow: u64, amounts: Vec<u64>, min_outs: Vec<u64> },
    Close { min_outs: Vec<u64> },
    Liquidate,
}

#[derive(BorshSerialize, BorshDeserialize, Debug, Default)]
pub struct Pool {
    pub tag: u8, // 1
    pub admin: Pubkey,
    pub mint: Pubkey,
    pub vault: Pubkey,
    pub total_shares: u64,
    pub total_borrowed: u64,
    pub bad_debt: u64,
    pub max_lev_bps: u16,
    pub maint_bps: u16,
    pub close_buffer: u32,
    pub rate_bps_per_hour: u16,
    pub bump: u8,
}

#[derive(BorshSerialize, BorshDeserialize, Debug, Default)]
pub struct Lender {
    pub tag: u8, // 2
    pub pool: Pubkey,
    pub owner: Pubkey,
    pub shares: u64,
    pub bump: u8,
}

#[derive(BorshSerialize, BorshDeserialize, Debug, Default)]
pub struct Position {
    pub tag: u8, // 3
    pub pool: Pubkey,
    pub owner: Pubkey,
    pub nonce: u64,
    pub end_ts: i64,
    pub opened_ts: i64,
    pub n_legs: u8,
    pub legs: [Pubkey; MAX_LEGS],
    pub margin: u64,
    pub debt: u64,
    pub status: u8, // 0 open, 1 closed by owner, 2 liquidated, 3 wound down
    pub proceeds: u64,
    pub bump: u8,
}

const POOL_SIZE: usize = 1 + 32 * 3 + 8 * 3 + 2 + 2 + 4 + 2 + 1;
const LENDER_SIZE: usize = 1 + 32 + 32 + 8 + 1;
const POSITION_SIZE: usize = 1 + 32 + 32 + 8 + 8 + 8 + 1 + 32 * MAX_LEGS + 8 + 8 + 1 + 8 + 1;

#[derive(Debug)]
#[repr(u32)]
pub enum MarginError {
    TooMuchLeverage = 1,
    TooLateToOpen,
    Healthy,
    NotOwner,
    BadAccount,
    PositionClosed,
    BadLegs,
    PoolEmpty,
    Math,
}
impl From<MarginError> for ProgramError {
    fn from(e: MarginError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    match MarginIx::try_from_slice(data).map_err(|_| ProgramError::InvalidInstructionData)? {
        MarginIx::InitPool { max_lev_bps, maint_bps, close_buffer, rate_bps_per_hour } => {
            init_pool(program_id, accounts, max_lev_bps, maint_bps, close_buffer, rate_bps_per_hour)
        }
        MarginIx::Deposit { amount } => deposit(program_id, accounts, amount),
        MarginIx::Withdraw { shares } => withdraw(program_id, accounts, shares),
        MarginIx::Open { nonce, margin, borrow, amounts, min_outs } => open(program_id, accounts, nonce, margin, borrow, amounts, min_outs),
        MarginIx::Close { min_outs } => unwind(program_id, accounts, Some(min_outs)),
        MarginIx::Liquidate => unwind(program_id, accounts, None),
    }
}

// ---------- helpers ----------

fn token_amount(acc: &AccountInfo, owner: &Pubkey, mint: &Pubkey) -> Result<u64, ProgramError> {
    if acc.owner != &TOKEN_PROGRAM {
        return Err(MarginError::BadAccount.into());
    }
    let d = acc.try_borrow_data()?;
    if d.len() < 72 || &d[0..32] != mint.as_ref() || &d[32..64] != owner.as_ref() {
        return Err(MarginError::BadAccount.into());
    }
    Ok(u64::from_le_bytes(d[64..72].try_into().unwrap()))
}

fn transfer<'a>(token_program: &AccountInfo<'a>, from: &AccountInfo<'a>, to: &AccountInfo<'a>, authority: &AccountInfo<'a>, amount: u64, seeds: &[&[&[u8]]]) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    let ix = Instruction {
        program_id: TOKEN_PROGRAM,
        accounts: vec![AccountMeta::new(*from.key, false), AccountMeta::new(*to.key, false), AccountMeta::new_readonly(*authority.key, true)],
        data,
    };
    let infos = [from.clone(), to.clone(), authority.clone(), token_program.clone()];
    if seeds.is_empty() { invoke(&ix, &infos) } else { invoke_signed(&ix, &infos, seeds) }
}

fn create_pda<'a>(payer: &AccountInfo<'a>, acc: &AccountInfo<'a>, sys: &AccountInfo<'a>, program_id: &Pubkey, size: usize, seeds: &[&[u8]]) -> ProgramResult {
    let lamports = Rent::get()?.minimum_balance(size);
    invoke_signed(
        &system_instruction::create_account(payer.key, acc.key, lamports, size as u64, program_id),
        &[payer.clone(), acc.clone(), sys.clone()],
        &[seeds],
    )
}

fn save<T: BorshSerialize>(v: &T, acc: &AccountInfo) -> ProgramResult {
    let mut d = acc.try_borrow_mut_data()?;
    let bytes = borsh::to_vec(v).map_err(|_| ProgramError::InvalidAccountData)?;
    d[..bytes.len()].copy_from_slice(&bytes);
    Ok(())
}

fn load<T: BorshDeserialize>(acc: &AccountInfo, program_id: &Pubkey) -> Result<T, ProgramError> {
    if acc.owner != program_id {
        return Err(MarginError::BadAccount.into());
    }
    let d = acc.try_borrow_data()?;
    T::deserialize(&mut &d[..]).map_err(|_| ProgramError::InvalidAccountData)
}

/// pm-AMM Market: discriminator(8) authority(32) market_id(8) collateral_mint(32) yes_mint(32) no_mint(32) vault(32) start_ts(8) end_ts(8)
fn market_end_ts(market: &AccountInfo) -> Result<i64, ProgramError> {
    if market.owner != &PM_AMM {
        return Err(MarginError::BadLegs.into());
    }
    let d = market.try_borrow_data()?;
    Ok(i64::from_le_bytes(d[184..192].try_into().unwrap()))
}

fn pool_assets(pool: &Pool, vault: &AccountInfo, pool_key: &Pubkey) -> Result<u64, ProgramError> {
    let cash = token_amount(vault, pool_key, &pool.mint)?;
    cash.checked_add(pool.total_borrowed).ok_or(MarginError::Math.into())
}

struct Leg<'a> {
    market: AccountInfo<'a>,
    yes_mint: AccountInfo<'a>,
    no_mint: AccountInfo<'a>,
    market_vault: AccountInfo<'a>,
    pos_yes: AccountInfo<'a>,
    pos_no: AccountInfo<'a>,
}

struct SwapCtx<'a> {
    pm_amm: AccountInfo<'a>,
    collateral_mint: AccountInfo<'a>,
    dao_usdc: AccountInfo<'a>,
    creator_usdc: AccountInfo<'a>,
    token_program: AccountInfo<'a>,
}

fn swap<'a>(cx: &SwapCtx<'a>, leg: &Leg<'a>, position: &AccountInfo<'a>, pos_usdc: &AccountInfo<'a>, dir: u8, amount_in: u64, min_out: u64, seeds: &[&[u8]]) -> ProgramResult {
    if amount_in == 0 {
        return Ok(());
    }
    let mut data = SWAP_DISC.to_vec();
    data.push(dir);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_out.to_le_bytes());
    let ix = Instruction {
        program_id: PM_AMM,
        accounts: vec![
            AccountMeta::new(*position.key, true),
            AccountMeta::new(*leg.market.key, false),
            AccountMeta::new_readonly(*cx.collateral_mint.key, false),
            AccountMeta::new(*leg.yes_mint.key, false),
            AccountMeta::new(*leg.no_mint.key, false),
            AccountMeta::new(*leg.market_vault.key, false),
            AccountMeta::new(*pos_usdc.key, false),
            AccountMeta::new(*leg.pos_yes.key, false),
            AccountMeta::new(*leg.pos_no.key, false),
            AccountMeta::new(*cx.dao_usdc.key, false),
            AccountMeta::new(*cx.creator_usdc.key, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM, false),
        ],
        data,
    };
    invoke_signed(
        &ix,
        &[
            position.clone(), leg.market.clone(), cx.collateral_mint.clone(), leg.yes_mint.clone(), leg.no_mint.clone(), leg.market_vault.clone(),
            pos_usdc.clone(), leg.pos_yes.clone(), leg.pos_no.clone(), cx.dao_usdc.clone(), cx.creator_usdc.clone(), cx.token_program.clone(), cx.pm_amm.clone(),
        ],
        &[seeds],
    )
}

// ---------- pool ----------

fn init_pool(program_id: &Pubkey, accounts: &[AccountInfo], max_lev_bps: u16, maint_bps: u16, close_buffer: u32, rate_bps_per_hour: u16) -> ProgramResult {
    let it = &mut accounts.iter();
    let admin = next_account_info(it)?;
    let pool_acc = next_account_info(it)?;
    let mint = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let sys = next_account_info(it)?;
    if !admin.is_signer || sys.key != &system_program::ID {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let (pda, bump) = Pubkey::find_program_address(&[b"pool", mint.key.as_ref()], program_id);
    if &pda != pool_acc.key {
        return Err(MarginError::BadAccount.into());
    }
    token_amount(vault, &pda, mint.key)?; // vault must be the pool's token account for this mint
    create_pda(admin, pool_acc, sys, program_id, POOL_SIZE, &[b"pool", mint.key.as_ref(), &[bump]])?;
    if max_lev_bps < 10_000 || max_lev_bps > 50_000 || maint_bps < 10_000 {
        return Err(MarginError::TooMuchLeverage.into());
    }
    save(&Pool { tag: 1, admin: *admin.key, mint: *mint.key, vault: *vault.key, max_lev_bps, maint_bps, close_buffer, rate_bps_per_hour, bump, ..Default::default() }, pool_acc)
}

fn deposit(program_id: &Pubkey, accounts: &[AccountInfo], amount: u64) -> ProgramResult {
    let it = &mut accounts.iter();
    let owner = next_account_info(it)?;
    let pool_acc = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let owner_usdc = next_account_info(it)?;
    let lender_acc = next_account_info(it)?;
    let token_program = next_account_info(it)?;
    let sys = next_account_info(it)?;
    if !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let mut pool: Pool = load(pool_acc, program_id)?;
    if vault.key != &pool.vault {
        return Err(MarginError::BadAccount.into());
    }
    let (lpda, lbump) = Pubkey::find_program_address(&[b"lender", pool_acc.key.as_ref(), owner.key.as_ref()], program_id);
    if &lpda != lender_acc.key {
        return Err(MarginError::BadAccount.into());
    }
    let mut lender = if lender_acc.data_is_empty() {
        create_pda(owner, lender_acc, sys, program_id, LENDER_SIZE, &[b"lender", pool_acc.key.as_ref(), owner.key.as_ref(), &[lbump]])?;
        Lender { tag: 2, pool: *pool_acc.key, owner: *owner.key, shares: 0, bump: lbump }
    } else {
        load(lender_acc, program_id)?
    };
    let assets = pool_assets(&pool, vault, pool_acc.key)?;
    let shares = if pool.total_shares == 0 || assets == 0 {
        amount
    } else {
        ((amount as u128) * (pool.total_shares as u128) / (assets as u128)) as u64
    };
    transfer(token_program, owner_usdc, vault, owner, amount, &[])?;
    pool.total_shares = pool.total_shares.checked_add(shares).ok_or(MarginError::Math)?;
    lender.shares = lender.shares.checked_add(shares).ok_or(MarginError::Math)?;
    save(&pool, pool_acc)?;
    save(&lender, lender_acc)
}

fn withdraw(program_id: &Pubkey, accounts: &[AccountInfo], shares: u64) -> ProgramResult {
    let it = &mut accounts.iter();
    let owner = next_account_info(it)?;
    let pool_acc = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let owner_usdc = next_account_info(it)?;
    let lender_acc = next_account_info(it)?;
    let token_program = next_account_info(it)?;
    let mut pool: Pool = load(pool_acc, program_id)?;
    let mut lender: Lender = load(lender_acc, program_id)?;
    if !owner.is_signer || lender.owner != *owner.key || lender.pool != *pool_acc.key || vault.key != &pool.vault {
        return Err(MarginError::NotOwner.into());
    }
    if shares > lender.shares || pool.total_shares == 0 {
        return Err(MarginError::Math.into());
    }
    let assets = pool_assets(&pool, vault, pool_acc.key)?;
    let amount = ((shares as u128) * (assets as u128) / (pool.total_shares as u128)) as u64;
    let mint = pool.mint;
    let seeds: &[&[u8]] = &[b"pool", mint.as_ref(), &[pool.bump]];
    transfer(token_program, vault, owner_usdc, pool_acc, amount, &[seeds])?; // fails if the cash is lent out
    pool.total_shares -= shares;
    lender.shares -= shares;
    save(&pool, pool_acc)?;
    save(&lender, lender_acc)
}

// ---------- positions ----------

struct Common<'a> {
    caller: AccountInfo<'a>,
    pool_acc: AccountInfo<'a>,
    vault: AccountInfo<'a>,
    owner_usdc: AccountInfo<'a>,
    position: AccountInfo<'a>,
    pos_usdc: AccountInfo<'a>,
    sys: AccountInfo<'a>,
    cx: SwapCtx<'a>,
    legs: Vec<Leg<'a>>,
}

fn parse_common<'a>(accounts: &[AccountInfo<'a>], with_caller_usdc: bool) -> Result<(Common<'a>, Option<AccountInfo<'a>>), ProgramError> {
    let it = &mut accounts.iter();
    let caller = next_account_info(it)?.clone();
    let pool_acc = next_account_info(it)?.clone();
    let vault = next_account_info(it)?.clone();
    let owner_usdc = next_account_info(it)?.clone();
    let position = next_account_info(it)?.clone();
    let pos_usdc = next_account_info(it)?.clone();
    let token_program = next_account_info(it)?.clone();
    let sys = next_account_info(it)?.clone();
    let pm_amm = next_account_info(it)?.clone();
    let collateral_mint = next_account_info(it)?.clone();
    let dao_usdc = next_account_info(it)?.clone();
    let creator_usdc = next_account_info(it)?.clone();
    let caller_usdc = if with_caller_usdc { Some(next_account_info(it)?.clone()) } else { None };
    if token_program.key != &TOKEN_PROGRAM || pm_amm.key != &PM_AMM {
        return Err(MarginError::BadAccount.into());
    }
    let rest: Vec<AccountInfo<'a>> = it.cloned().collect();
    if rest.is_empty() || rest.len() % 6 != 0 || rest.len() / 6 > MAX_LEGS {
        return Err(MarginError::BadLegs.into());
    }
    let legs = rest
        .chunks(6)
        .map(|c| Leg { market: c[0].clone(), yes_mint: c[1].clone(), no_mint: c[2].clone(), market_vault: c[3].clone(), pos_yes: c[4].clone(), pos_no: c[5].clone() })
        .collect();
    Ok((
        Common { caller, pool_acc, vault, owner_usdc, position, pos_usdc, sys, cx: SwapCtx { pm_amm, collateral_mint, dao_usdc, creator_usdc, token_program }, legs },
        caller_usdc,
    ))
}

fn open<'a>(program_id: &Pubkey, accounts: &[AccountInfo<'a>], nonce: u64, margin: u64, borrow: u64, amounts: Vec<u64>, min_outs: Vec<u64>) -> ProgramResult {
    let (c, _) = parse_common(accounts, false)?;
    let owner = &c.caller;
    if !owner.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let mut pool: Pool = load(&c.pool_acc, program_id)?;
    if c.vault.key != &pool.vault || c.cx.collateral_mint.key != &pool.mint {
        return Err(MarginError::BadAccount.into());
    }
    if amounts.len() != c.legs.len() || min_outs.len() != c.legs.len() {
        return Err(MarginError::BadLegs.into());
    }
    // Leverage = (margin + borrow) / margin <= max_lev
    let max_borrow = (margin as u128) * ((pool.max_lev_bps as u128).saturating_sub(10_000)) / 10_000;
    if (borrow as u128) > max_borrow {
        return Err(MarginError::TooMuchLeverage.into());
    }
    let total: u64 = amounts.iter().try_fold(0u64, |a, b| a.checked_add(*b)).ok_or(MarginError::Math)?;
    if total > margin.checked_add(borrow).ok_or(MarginError::Math)? {
        return Err(MarginError::Math.into());
    }
    let now = Clock::get()?.unix_timestamp;
    let end_ts = market_end_ts(&c.legs[0].market)?;
    for l in &c.legs {
        if market_end_ts(&l.market)? != end_ts {
            return Err(MarginError::BadLegs.into());
        }
    }
    if end_ts - now <= pool.close_buffer as i64 {
        return Err(MarginError::TooLateToOpen.into());
    }

    let nonce_b = nonce.to_le_bytes();
    let (ppda, pbump) = Pubkey::find_program_address(&[b"pos", owner.key.as_ref(), &nonce_b], program_id);
    if &ppda != c.position.key {
        return Err(MarginError::BadAccount.into());
    }
    let pos_seeds: &[&[u8]] = &[b"pos", owner.key.as_ref(), &nonce_b, &[pbump]];
    create_pda(owner, &c.position, &c.sys, program_id, POSITION_SIZE, pos_seeds)?;
    token_amount(&c.pos_usdc, &ppda, &pool.mint)?;

    // Margin from the owner, the loan from the pool, both into the position's USDC account.
    transfer(&c.cx.token_program, &c.owner_usdc, &c.pos_usdc, owner, margin, &[])?;
    let mint = pool.mint;
    let pool_seeds: &[&[u8]] = &[b"pool", mint.as_ref(), &[pool.bump]];
    if token_amount(&c.vault, c.pool_acc.key, &mint)? < borrow {
        return Err(MarginError::PoolEmpty.into());
    }
    transfer(&c.cx.token_program, &c.vault, &c.pos_usdc, &c.pool_acc, borrow, &[pool_seeds])?;

    let mut legs = [Pubkey::default(); MAX_LEGS];
    for (i, l) in c.legs.iter().enumerate() {
        token_amount(&l.pos_yes, &ppda, l.yes_mint.key)?;
        swap(&c.cx, l, &c.position, &c.pos_usdc, USDC_TO_YES, amounts[i], min_outs[i], pos_seeds)?;
        legs[i] = *l.market.key;
    }
    pool.total_borrowed = pool.total_borrowed.checked_add(borrow).ok_or(MarginError::Math)?;
    save(&pool, &c.pool_acc)?;
    save(
        &Position { tag: 3, pool: *c.pool_acc.key, owner: *owner.key, nonce, end_ts, opened_ts: now, n_legs: c.legs.len() as u8, legs, margin, debt: borrow, status: 0, proceeds: 0, bump: pbump },
        &c.position,
    )?;
    msg!("open margin={} borrow={} legs={}", margin, borrow, c.legs.len());
    Ok(())
}

/// Close (owner, with slippage limits) or Liquidate (anyone). Sells every leg, repays the pool.
fn unwind<'a>(program_id: &Pubkey, accounts: &[AccountInfo<'a>], close_min_outs: Option<Vec<u64>>) -> ProgramResult {
    let liquidating = close_min_outs.is_none();
    let (c, caller_usdc) = parse_common(accounts, liquidating)?;
    if !c.caller.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let mut pool: Pool = load(&c.pool_acc, program_id)?;
    let mut pos: Position = load(&c.position, program_id)?;
    if pos.status != 0 {
        return Err(MarginError::PositionClosed.into());
    }
    if pos.pool != *c.pool_acc.key || c.vault.key != &pool.vault || c.cx.collateral_mint.key != &pool.mint {
        return Err(MarginError::BadAccount.into());
    }
    if !liquidating && pos.owner != *c.caller.key {
        return Err(MarginError::NotOwner.into());
    }
    if c.legs.len() != pos.n_legs as usize {
        return Err(MarginError::BadLegs.into());
    }
    let mint = pool.mint;
    token_amount(&c.owner_usdc, &pos.owner, &mint)?; // payout goes to the owner's USDC account only

    let nonce_b = pos.nonce.to_le_bytes();
    let pos_seeds: &[&[u8]] = &[b"pos", pos.owner.as_ref(), &nonce_b, &[pos.bump]];
    let before = token_amount(&c.pos_usdc, c.position.key, &mint)?;
    for (i, l) in c.legs.iter().enumerate() {
        if l.market.key != &pos.legs[i] {
            return Err(MarginError::BadLegs.into());
        }
        let shares = token_amount(&l.pos_yes, c.position.key, l.yes_mint.key)?;
        let min_out = close_min_outs.as_ref().map(|m| m.get(i).copied().unwrap_or(0)).unwrap_or(0);
        swap(&c.cx, l, &c.position, &c.pos_usdc, YES_TO_USDC, shares, min_out, pos_seeds)?;
    }
    let cash = token_amount(&c.pos_usdc, c.position.key, &mint)?;
    let proceeds = cash.saturating_sub(before);

    let now = Clock::get()?.unix_timestamp;
    let elapsed = (now - pos.opened_ts).max(0) as u128;
    let interest = ((pos.debt as u128) * (pool.rate_bps_per_hour as u128) * elapsed / 3600 / 10_000) as u64;
    let owed = pos.debt.checked_add(interest).ok_or(MarginError::Math)?;

    let mut status = 1;
    let mut fee = 0;
    if liquidating {
        let wind_down = now >= pos.end_ts - pool.close_buffer as i64;
        let unhealthy = (cash as u128) * 10_000 < (owed as u128) * (pool.maint_bps as u128);
        if !wind_down && !unhealthy {
            return Err(MarginError::Healthy.into()); // reverts the sale too
        }
        status = if unhealthy { 2 } else { 3 };
        fee = cash * LIQ_FEE_BPS / 10_000;
    }

    let repay = owed.min(cash - fee);
    transfer(&c.cx.token_program, &c.pos_usdc, &c.vault, &c.position, repay, &[pos_seeds])?;
    if let Some(cu) = &caller_usdc {
        token_amount(cu, c.caller.key, &mint)?;
        transfer(&c.cx.token_program, &c.pos_usdc, cu, &c.position, fee, &[pos_seeds])?;
    }
    let rest = cash - fee - repay;
    transfer(&c.cx.token_program, &c.pos_usdc, &c.owner_usdc, &c.position, rest, &[pos_seeds])?;

    pool.total_borrowed = pool.total_borrowed.saturating_sub(pos.debt);
    if repay < owed {
        pool.bad_debt = pool.bad_debt.saturating_add(owed - repay);
    }
    pos.status = status;
    pos.proceeds = proceeds;
    save(&pool, &c.pool_acc)?;
    save(&pos, &c.position)?;
    msg!("unwind status={} proceeds={} owed={} repaid={} fee={} to_owner={}", status, proceeds, owed, repay, fee, rest);
    Ok(())
}
