// Instruction builders for each planner action. Builders only read chain
// state; whether to send is the planner's decision.
import { type Keypair, PublicKey, SYSVAR_SLOT_HASHES_PUBKEY, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";
import {
  delegateBufferPdaFromDelegatedAccountAndOwnerProgram,
  delegationMetadataPdaFromDelegatedAccount,
  permissionPdaFromAccount,
} from "@magicblock-labs/ephemeral-rollups-sdk";
import type { Chain } from "./chain.ts";
import type { Action } from "./plan.ts";

const { BN } = anchor;

export interface Built {
  layer: "base" | "er";
  ixs: TransactionInstruction[];
  payer: Keypair;
}

export interface RoundCtx {
  round: PublicKey;
  data: any; // decoded Round
  wallets: PublicKey[];
}

export async function build(chain: Chain, a: Action, ctx: RoundCtx | null): Promise<Built> {
  const keeper = chain.cfg.keeper;
  const sponsor = chain.cfg.sponsor;
  const m = chain.m;
  const base = (ixs: TransactionInstruction[], payer = keeper): Built => ({ layer: "base", ixs, payer });
  const er = (ixs: TransactionInstruction[]): Built => ({ layer: "er", ixs, payer: keeper });

  if (a.kind === "create_round") {
    const config = await chain.fetchConfig();
    const id = BigInt(config.nextRoundId.toString());
    const round = chain.roundPda(id);
    return base(
      [
        await m
          .createRound(new BN(id.toString()))
          .accountsStrict({
            config: chain.configPda(),
            rules: chain.rulesPda(config.activeRulesVersion),
            round,
            vault: chain.vaultPda(round),
            payer: sponsor.publicKey,
            systemProgram: SystemProgram.programId,
          })
          .instruction(),
      ],
      sponsor,
    );
  }

  if (!ctx) throw new Error(`${a.kind} needs a round`);
  const { round, data: r, wallets } = ctx;
  const seatWallet = () => {
    const w = wallets[a.seat!];
    if (!w) throw new Error(`no seat ${a.seat}`);
    return w;
  };
  const transition = async (method: string) =>
    m[method]().accountsStrict({ config: chain.configPda(), round, rules: r.rules }).instruction();

  switch (a.kind) {
    case "seal_lobby":
      return base([await transition("sealLobby")]);
    case "cancel_timeout":
      return base([await transition("cancelTimeout")]);
    case "schedule_round":
      return base([await transition("scheduleRound")]);
    case "finalize_round":
      return base([await transition("finalizeRound")]);
    case "request_pair": {
      const programIdentity = PublicKey.findProgramAddressSync([Buffer.from("identity")], chain.cfg.programId)[0];
      return base([
        await m
          .requestPair()
          .accountsStrict({
            payer: keeper.publicKey,
            round,
            oracleQueue: chain.cfg.vrfQueue,
            programIdentity,
            vrfProgram: chain.cfg.vrfProgram,
            slotHashes: SYSVAR_SLOT_HASHES_PUBKEY,
            systemProgram: SystemProgram.programId,
          })
          .instruction(),
      ]);
    }
    case "init_shot": {
      const w = seatWallet();
      return base(
        [
          await m
            .initShot()
            .accountsStrict({
              payer: sponsor.publicKey,
              round,
              rules: r.rules,
              entry: chain.entryPda(round, w),
              shot: chain.shotPda(round, w),
              systemProgram: SystemProgram.programId,
            })
            .instruction(),
        ],
        sponsor,
      );
    }
    case "delegate_shot": {
      const w = seatWallet();
      const shot = chain.shotPda(round, w);
      return base([
        await m
          .delegateShot()
          .accountsStrict({
            payer: keeper.publicKey,
            round,
            wallet: w,
            bufferShot: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(shot, chain.cfg.programId),
            delegationRecordShot: chain.delegationRecord(shot),
            delegationMetadataShot: delegationMetadataPdaFromDelegatedAccount(shot),
            shot,
            validator: chain.cfg.teeValidator,
            ownerProgram: chain.cfg.programId,
            delegationProgram: chain.cfg.delegationProgram,
            systemProgram: SystemProgram.programId,
          })
          .instruction(),
      ]);
    }
    case "mark_ready": {
      const seats = a.seats ?? [];
      return base([
        await m
          .markReady(Buffer.from(seats))
          .accountsStrict({ round })
          .remainingAccounts(
            seats.flatMap((s) => {
              const shot = chain.shotPda(round, wallets[s]!);
              return [
                { pubkey: shot, isSigner: false, isWritable: false },
                { pubkey: chain.delegationRecord(shot), isSigner: false, isWritable: false },
              ];
            }),
          )
          .instruction(),
      ]);
    }
    case "init_permission": {
      const shot = chain.shotPda(round, seatWallet());
      return er([
        await m
          .initPermission()
          .accountsPartial({ payer: keeper.publicKey, shot, permission: permissionPdaFromAccount(shot) })
          .instruction(),
      ]);
    }
    case "seal_and_return":
      return er([
        await m
          .sealAndReturnShot()
          .accountsPartial({ payer: keeper.publicKey, shot: chain.shotPda(round, seatWallet()) })
          .instruction(),
      ]);
    case "register_reveal": {
      const w = seatWallet();
      return base([
        await m
          .registerReveal()
          .accountsStrict({ round, entry: chain.entryPda(round, w), shot: chain.shotPda(round, w) })
          .instruction(),
      ]);
    }
    case "score_entry":
      return base([await m.scoreEntry().accountsStrict({ round, entry: chain.entryPda(round, seatWallet()) }).instruction()]);
    case "claim_for": {
      const w = seatWallet();
      return base([
        await m
          .claimFor()
          .accountsStrict({ round, vault: chain.vaultPda(round), entry: chain.entryPda(round, w), wallet: w })
          .instruction(),
      ]);
    }
    case "close_vault":
      return base([
        await m.closeVault().accountsStrict({ round, vault: chain.vaultPda(round), rentPayer: r.rentPayer }).instruction(),
      ]);
    case "close_shot": {
      const shot = chain.shotPda(round, seatWallet());
      const info = await chain.conn.getAccountInfo(shot, "confirmed");
      if (!info) throw new Error("shot record already closed");
      const rec = chain.decode("shotRecord", info.data);
      return base([await m.closeShot().accountsStrict({ round, shot, rentPayer: rec.rentPayer }).instruction()]);
    }
    default:
      throw new Error(`no builder for ${a.kind}`);
  }
}
