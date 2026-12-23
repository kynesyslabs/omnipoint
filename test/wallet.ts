import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { RPCResponseWithValidityData, Transaction } from "@kynesyslabs/demosdk/types";

export function transaction(hash: string): Transaction {
  return {
    hash, signature: null, ed25519_signature: "", status: "pending", blockNumber: null,
    content: {
      type: "native", from: "sender", from_ed25519_address: "sender", to: "receiver", amount: 1,
      data: ["native", { nativeOperation: "send", args: ["receiver", 1] }],
      gcr_edits: [], nonce: 1, timestamp: 1,
      transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0 },
    },
  };
}

export function confirmation(hash: string | undefined, key: string, signer = ""): RPCResponseWithValidityData {
  return { result: 200, require_reply: false, extra: null, response: {
    data: { valid: true, transaction: transaction(hash ?? ""), message: "", reference_block: 1,
      gas_operation: { operator: "", actor: "", params: {}, hash: "", nonce: 0, timestamp: 0,
        status: true, fees: { network_fee: 0, rpc_fee: 0, additional_fee: 0 } } },
    rpc_public_key: { type: "ed25519", data: key },
    signature: { type: "ed25519", data: signer },
  } };
}
export async function sdk(url: URL) {
  const { Demos } = await import("@kynesyslabs/demosdk/websdk");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  return {
    async call(method: string, message: string, data: Transaction, extra: string) {
      if (extra === "confirmTx" && data.signature === null) {
        data.content.from_ed25519_address = "0x" + raw.toString("hex");
        data.content.to = data.hash;
        data.hash = createHash("sha256").update(JSON.stringify(data.content)).digest("hex");
        data.signature = { type: "ed25519", data: "0x" + sign(null, Buffer.from(data.hash), privateKey).toString("hex") };
      }
      return Demos.prototype.call.call(this as any, method as any, message, data, extra as any);
    }, nodeCall: Demos.prototype.nodeCall,
    getAddressNonce: Demos.prototype.getAddressNonce,
    rpc_url: url + "rpc/", walletConnected: true, algorithm: "ed25519",
    keypair: { publicKey: new Uint8Array(raw) },
    crypto: { sign: async (_algorithm: string, message: Uint8Array) => ({ signature: sign(null, message, privateKey) }) },
  } as unknown as InstanceType<typeof Demos>;
}
