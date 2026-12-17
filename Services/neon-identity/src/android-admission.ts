import { execFile } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { z } from "zod";

import type { AndroidPolicy } from "./config.js";

export const androidProofSchema = z.object({
    challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    chain: z.array(z.base64().max(8192)).min(2).max(8),
    signature: z.base64().min(8).max(128),
}).strict();

export type AndroidProof = z.infer<typeof androidProofSchema>;

/** The attested P-256 key, as the RFC 7800 confirmation key carried in the ticket. */
export type AndroidKeyJwk = { kty: "EC"; crv: "P-256"; x: string; y: string };

const coordinate = /^[A-Za-z0-9_-]{43}$/;

/** Converts the verifier's base64 SubjectPublicKeyInfo to a P-256 JWK, or null. */
export function attestedKeyJwk(spkiBase64: string): AndroidKeyJwk | null {
    try {
        const jwk = createPublicKey({ key: Buffer.from(spkiBase64, "base64"), format: "der", type: "spki" }).export({ format: "jwk" });
        if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !coordinate.test(jwk.x ?? "") || !coordinate.test(jwk.y ?? "")) return null;
        return { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! };
    } catch {
        return null;
    }
}

let activeChecks = 0;
/**
 * Returns the attested key when the proof verifies, or null when it is rejected.
 * The key is embedded in the ticket so the game server can require possession at join.
 */
export async function verifyAndroidProof(policy: AndroidPolicy, proof: AndroidProof): Promise<AndroidKeyJwk | null> {
    if (activeChecks >= 4) throw new Error("Android verifier busy");
    activeChecks++;
    try {
        return await new Promise<AndroidKeyJwk | null>((resolve, reject) => {
            const args = [policy.package_name, policy.signer_sha256, String(policy.minimum_version)];
            const verifier = execFile(policy.verifier, args, { timeout: 12_000, maxBuffer: 4096, killSignal: "SIGKILL" },
                (error, stdout) => {
                    if (error?.code === 3) return resolve(null);
                    if (error) return reject(new Error("Android verifier unavailable"));
                    const [status, key, ...rest] = stdout.trim().split(" ");
                    if (status !== "verified" || !key || rest.length) return reject(new Error("Android verifier output is invalid"));
                    const jwk = attestedKeyJwk(key);
                    if (!jwk) return reject(new Error("Android verifier returned an unsupported key"));
                    resolve(jwk);
                });
            verifier.stdin?.on("error", reject);
            verifier.stdin?.end(JSON.stringify(proof));
        });
    } finally {
        activeChecks--;
    }
}
