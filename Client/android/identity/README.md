# Sideloaded launcher integration

The [companion Android launcher](https://github.com/samuk190/mta-sa-neon-android/pull/6) implements the current game protocol, gameplay fixes and optional ticket client. For ordinary PC and Android play, use the [default server configuration](../../../Services/neon-identity/README.md#configure-the-game-server). The details below apply to verified Android-only servers.

The proof helper uses the `org.mtamobile.identity` Kotlin package. Configure the issuer with the installed APK’s application ID and signer. The launcher contacts its trusted identity issuer using its existing session. HTTP 428 with `android_proof_required` starts one Keystore attestation on a worker thread. The client signs the domain string `neon-android-ticket-v1`, one zero byte and the raw 32-byte challenge with the fresh P-256 key. It sends the challenge, the leaf-first DER certificate chain and the DER ECDSA signature in one retry. Certificate and signature fields use ordinary padded Base64. The challenge uses unpadded Base64url.

### Join-time key proof

The issued ticket names the attested public key in its `cnf.jwk` claim (RFC 7800), so the ticket alone does not admit a player. Keep the Keystore key until the join it was attested for has completed, then delete it.

1. In an `android-required` server's mod-name reply (`PACKET_ID_MOD_NAME`), the server ID string is followed by 32 raw nonce bytes. A new nonce is issued for each connection and is valid for one join attempt within two minutes.
2. Sign the domain string `neon-android-join-v1`, one zero byte, the 32 nonce bytes and the ASCII ticket `jti` with the attested key (`SHA256withECDSA`).
3. Append the DER signature to `PACKET_ID_PLAYER_JOINDATA` as one more length-prefixed string immediately after the ticket.

The server refuses an Android ticket without a valid signature for that connection's nonce, so a desktop client cannot use a phone's unused ticket.

The launcher pins the issuer base URL in `NeonIdentityApi.BASE`. A private deployment needs a build configured for its own trusted HTTPS issuer and a session opened with that issuer. Never send a session token to a URL advertised by a game server.

See the [issuer configuration](../../../Services/neon-identity/README.md#sideloaded-android-ticket-policy) and the [gameplay test](../../../test-resources/android-session-test/README.md).

## Physical-device proof test

The optional `androidTest/DeviceProofTest.kt` instrumentation runs the same proof generator in the installed application's context. In a debug checkout, copy it into `app/src/androidTest/java/org/mtamobile/identity/test/` and set `testInstrumentationRunner = "org.mtamobile.identity.test.DeviceProofTest"` in the test build's `defaultConfig`. Build and install the debug app and its Android test APK with the same development signing identity.

For a private issuer test, set `APP_ID` and `TEST_APP_ID` to your installed launcher and instrumentation APK application IDs. Request a ticket with a test login, save the challenge from the 428 response, then run

```sh
adb shell am instrument -w -e challenge "$CHALLENGE" "$TEST_APP_ID/org.mtamobile.identity.test.DeviceProofTest"
adb exec-out run-as "$APP_ID" cat cache/neon-proof-test.json > proof.json
adb shell run-as "$APP_ID" rm -f cache/neon-proof-test.json
```

Submit the contents of `proof.json` as the `android_proof` object on the same authenticated ticket request before the challenge expires. Keep the raw certificate chain, proof and ticket private. The instrumented path tests issuance separately from the gameplay test.
