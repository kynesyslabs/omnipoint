// User calls OmniPoint forwards to validators. Gated validators serve user
// calls only through a gateway, so everything a wallet, explorer or dApp
// reads must be here; peer, consensus, sync and operator calls never are.

// nodeCall messages. The wallet set keeps its own admission profile.
export const WALLET_READS: ReadonlySet<string> = new Set([
  "getNetworkInfo", "getNetworkParameters",
  "getAddressNonce", "getAddressInfo", "getLastBlockNumber", "getLastBlockHash",
  "getBlockByNumber", "getBlockByHash", "getBlocks", "getTxByHash", "getTransactionStatus",
  "getTransactionHistory", "getTransactions", "token.getToken", "token.getBalance",
  "token.getAllowance", "token.getTokensOf", "token.callView",
]);

export const NODE_READS: ReadonlySet<string> = new Set([
  ...WALLET_READS,
  // Chain
  "getGenesisDataHash", "getChainIdentity", "getPreviousHashFromBlockNumber",
  "getPreviousHashFromBlockHash", "getBlockHeaderByNumber", "getBlockHeaderByHash", "getLastBlock",
  "getFinalizedHead", "getBlockSegment", "getValidatorSet", "getParticipantEnrollmentProof",
  "getBlockTransactions", "getTransactionProof", "getTxsByHashes", "getAllTxs", "getMempool",
  // Identity proofs
  "getNativeSubnetsTxs", "getTweet", "getDiscordMessage", "getDomainProof", "resolveUdDomain",
  // TLSNotary (requestTLSNproxy is body-bound to one node)
  "requestTLSNproxy", "tlsnotary.getInfo", "tlsnotary.getToken", "tlsnotary.getTokenStats",
  // L2PS
  "getL2PSNonce", "getL2PSParticipationById", "getL2PSMempoolInfo", "getL2PSTransactions",
  "getL2PSAccountTransactions",
  // Validators and governance
  "getValidatorInfo", "getValidators", "getStakedAmount", "getValidatorByMint",
  "getActiveProposals", "getProposalVotes", "getUpgradeHistory",
  // Storage programs
  "getStorageProof", "getStorageProgram", "getStorageProgramAll", "getStorageProgramFields",
  "getStorageProgramFieldType", "getStorageProgramLimits", "getStorageProgramItem",
  "getStorageProgramValue", "getStorageProgramsByOwner", "hasStorageProgramField", "searchStoragePrograms",
  // Atomic work
  "getAtomicWorkCapability", "getAtomicWorkReceipt", "getAtomicWorkStatus",
]);

// Answered from what only a member of the subnet holds. getL2PSNonce is chain
// state, so any node answers it.
export const L2PS_READS: ReadonlySet<string> = new Set([
  "getL2PSParticipationById", "getL2PSMempoolInfo", "getL2PSTransactions", "getL2PSAccountTransactions",
]);

export const TLSN_READS: ReadonlySet<string> = new Set(["requestTLSNproxy", "tlsnotary.getInfo"]);

// gcr_routine sub-methods: every read. syncNewBlock and updateSyncData are
// validator pushes.
export const GCR_READS: ReadonlySet<string> = new Set([
  "getIdentities", "getWeb2Identities", "getXmIdentities", "getUDIdentities", "getPoints",
  "getTopAccountsByPoints", "getReferralInfo", "validateReferralCode", "getAccountByIdentity",
  "getNomisScore", "getNomisIdentities", "getHumanPassportScore", "getHumanPassportClaim",
  "getHumanPassportIdentities", "getEthosScore", "getEthosIdentities", "getStorageProgram",
  "getStorageProgramsByOwner", "searchStoragePrograms",
]);

export const BRIDGE_METHODS: ReadonlySet<string> = new Set(["get_trade", "execute_trade"]);

// Reads that can return many records wait in the bulk lane.
export const BULK_READS: ReadonlySet<string> = new Set([
  "getTransactions", "getBlocks", "getTransactionHistory", "getAllTxs", "getMempool", "getBlockSegment",
  "getBlockTransactions", "getTxsByHashes", "getValidators", "getValidatorSet", "getActiveProposals",
  "getProposalVotes", "getUpgradeHistory", "getStorageProgramAll", "getStorageProgramsByOwner",
  "searchStoragePrograms", "getL2PSTransactions", "getL2PSAccountTransactions", "getNativeSubnetsTxs",
  "getTopAccountsByPoints",
]);
