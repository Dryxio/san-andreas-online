import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import { attestedKeyJwk } from "../src/android-admission.js";

describe("attestedKeyJwk", () => {
    it("converts an attested P-256 SubjectPublicKeyInfo to the ticket confirmation key", () => {
        const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
        const spki = publicKey.export({ format: "der", type: "spki" }).toString("base64");
        const expected = publicKey.export({ format: "jwk" });
        expect(attestedKeyJwk(spki)).toEqual({ kty: "EC", crv: "P-256", x: expected.x, y: expected.y });
    });

    it("rejects keys the game server cannot verify", () => {
        const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-384" });
        expect(attestedKeyJwk(publicKey.export({ format: "der", type: "spki" }).toString("base64"))).toBeNull();
        const { publicKey: ed } = generateKeyPairSync("ed25519");
        expect(attestedKeyJwk(ed.export({ format: "der", type: "spki" }).toString("base64"))).toBeNull();
        expect(attestedKeyJwk("not-a-key")).toBeNull();
    });
});
