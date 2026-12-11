// Verifies that an Android ticket is accepted only with a join-time signature from its attested key.
//
// Build against the real verifier (Crypto++ from vendor/, json-c from the system or vendor/):
//   mkdir -p /tmp/neon-stub && touch /tmp/neon-stub/StdInc.h
//   c++ -std=c++17 -I/tmp/neon-stub -Ivendor -I/usr/include/json-c -IServer/mods/deathmatch/logic \
//       Tests/standalone/test_neon_android_ticket_binding.cpp Server/mods/deathmatch/logic/CNeonIdentityTicket.cpp \
//       <libcryptopp.a built from vendor/cryptopp> -ljson-c -o /tmp/neon-ticket-binding && /tmp/neon-ticket-binding
#include "CNeonIdentityTicket.h"

#include <cryptopp/base64.h>
#include <cryptopp/dsa.h>
#include <cryptopp/eccrypto.h>
#include <cryptopp/filters.h>
#include <cryptopp/oids.h>
#include <cryptopp/osrng.h>
#include <cryptopp/xed25519.h>

#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <string>

namespace
{
    using Ecdsa = CryptoPP::ECDSA<CryptoPP::ECP, CryptoPP::SHA256>;
    CryptoPP::AutoSeededRandomPool random;
    int                            failures = 0;

    void Check(bool condition, const char* what)
    {
        if (!condition)
        {
            std::fprintf(stderr, "FAIL: %s\n", what);
            ++failures;
        }
    }

    std::string Base64Url(const std::string& data)
    {
        std::string encoded;
        CryptoPP::StringSource(data, true, new CryptoPP::Base64URLEncoder(new CryptoPP::StringSink(encoded), false));
        while (!encoded.empty() && encoded.back() == ',')
            encoded.pop_back();
        return encoded;
    }

    std::string Coordinate(const CryptoPP::Integer& value)
    {
        std::string bytes(32, '\0');
        value.Encode(reinterpret_cast<CryptoPP::byte*>(bytes.data()), bytes.size());
        return bytes;
    }

    struct DeviceKey
    {
        Ecdsa::PrivateKey privateKey;
        std::string       x, y;

        DeviceKey()
        {
            privateKey.Initialize(random, CryptoPP::ASN1::secp256r1());
            Ecdsa::PublicKey publicKey;
            privateKey.MakePublicKey(publicKey);
            x = Coordinate(publicKey.GetPublicElement().x);
            y = Coordinate(publicKey.GetPublicElement().y);
        }

        // Android Keystore returns ASN.1 DER ECDSA signatures.
        std::string SignJoin(const std::string& nonce, const std::string& ticketId) const
        {
            const std::string message = CNeonIdentityTicketVerifier::AndroidJoinMessage(nonce, ticketId);
            Ecdsa::Signer     signer(privateKey);
            std::string       p1363(signer.MaxSignatureLength(), '\0');
            p1363.resize(signer.SignMessage(random, reinterpret_cast<const CryptoPP::byte*>(message.data()), message.size(),
                                            reinterpret_cast<CryptoPP::byte*>(p1363.data())));
            std::string der(80, '\0');
            der.resize(CryptoPP::DSAConvertSignatureFormat(reinterpret_cast<CryptoPP::byte*>(der.data()), der.size(), CryptoPP::DSA_DER,
                                                           reinterpret_cast<const CryptoPP::byte*>(p1363.data()), p1363.size(), CryptoPP::DSA_P1363));
            return der;
        }
    };

    struct Issuer
    {
        CryptoPP::ed25519Signer signer;
        std::string             publicKey;

        Issuer() : signer(random)
        {
            CryptoPP::ed25519Verifier verifier(signer);
            const auto&               key = dynamic_cast<const CryptoPP::ed25519PublicKey&>(verifier.GetPublicKey());
            publicKey.assign(reinterpret_cast<const char*>(key.GetPublicKeyBytePtr()), CryptoPP::ed25519PublicKey::PUBLIC_KEYLENGTH);
        }

        std::string Ticket(const std::string& jti, const DeviceKey* device, bool android = true) const
        {
            const long long now = static_cast<long long>(std::time(nullptr));
            std::string     payload =
                "{\"iss\":\"https://identity.example.com\",\"aud\":\"neon-mobile\","
                "\"sub\":\"0f8fad5b-d9cb-469f-a165-70867728950e\",\"discord_id\":\"123456789012345678\","
                "\"server_endpoint\":\"192.0.2.1:22003\",\"jti\":\"" +
                jti + "\",\"iat\":" + std::to_string(now) + ",\"nbf\":" + std::to_string(now - 2) + ",\"exp\":" + std::to_string(now + 60);
            if (android)
                payload += ",\"android_admission\":\"hardware-key-v1\"";
            if (device)
                payload +=
                    ",\"cnf\":{\"jwk\":{\"kty\":\"EC\",\"crv\":\"P-256\",\"x\":\"" + Base64Url(device->x) + "\",\"y\":\"" + Base64Url(device->y) + "\"}}";
            payload += "}";
            const std::string signingInput = Base64Url("{\"alg\":\"EdDSA\",\"typ\":\"JWT\",\"kid\":\"android-v1\"}") + "." + Base64Url(payload);
            std::string       signature(CryptoPP::ed25519Signer::SIGNATURE_LENGTH, '\0');
            signer.SignMessage(random, reinterpret_cast<const CryptoPP::byte*>(signingInput.data()), signingInput.size(),
                               reinterpret_cast<CryptoPP::byte*>(signature.data()));
            return signingInput + "." + Base64Url(signature);
        }
    };

    std::string Nonce()
    {
        std::string nonce(CNeonIdentityTicketVerifier::ANDROID_JOIN_NONCE_LENGTH, '\0');
        random.GenerateBlock(reinterpret_cast<CryptoPP::byte*>(nonce.data()), nonce.size());
        return nonce;
    }
}

int main()
{
    Issuer                      issuer;
    CNeonIdentityTicketVerifier verifier;
    std::string                 error;
    Check(verifier.Configure("https://identity.example.com", "neon-mobile", "android-v1", Base64Url(issuer.publicKey), error), "configure verifier");

    const DeviceKey     phone;
    const DeviceKey     desktop;
    SNeonIdentityClaims claims;

    // The phone that was attested joins with its own key.
    {
        const std::string     ticket = issuer.Ticket("ticket-phone", &phone);
        SNeonAndroidJoinProof proof{Nonce(), {}};
        proof.signature = phone.SignJoin(proof.nonce, "ticket-phone");
        Check(verifier.VerifyAndConsume(ticket, claims, error, true, &proof), "attested phone is admitted");
        Check(claims.isAndroid, "attested phone is marked Android");
        Check(!verifier.VerifyAndConsume(ticket, claims, error, true, &proof), "ticket cannot be replayed");
    }

    // A desktop client holding the phone's unused ticket cannot sign with the attested key.
    {
        const std::string     ticket = issuer.Ticket("ticket-stolen", &phone);
        SNeonAndroidJoinProof proof{Nonce(), {}};
        proof.signature = desktop.SignJoin(proof.nonce, "ticket-stolen");
        Check(!verifier.VerifyAndConsume(ticket, claims, error, true, &proof), "transferred ticket signed by another key is refused");
        Check(!verifier.VerifyAndConsume(ticket, claims, error, true, nullptr), "transferred ticket without proof is refused");
        SNeonAndroidJoinProof empty{Nonce(), {}};
        Check(!verifier.VerifyAndConsume(ticket, claims, error, false, &empty), "Android claim without proof is refused in other modes too");

        // A signature recorded for one connection does not answer another connection's nonce.
        SNeonAndroidJoinProof earlier{Nonce(), {}};
        earlier.signature = phone.SignJoin(earlier.nonce, "ticket-stolen");
        SNeonAndroidJoinProof replayed{Nonce(), earlier.signature};
        Check(!verifier.VerifyAndConsume(ticket, claims, error, true, &replayed), "signature over a different nonce is refused");
        SNeonAndroidJoinProof otherTicket{Nonce(), {}};
        otherTicket.signature = phone.SignJoin(otherTicket.nonce, "ticket-other");
        Check(!verifier.VerifyAndConsume(ticket, claims, error, true, &otherTicket), "signature over a different jti is refused");

        // Failed proofs do not consume the ticket, so the phone itself can still join.
        SNeonAndroidJoinProof genuine{Nonce(), {}};
        genuine.signature = phone.SignJoin(genuine.nonce, "ticket-stolen");
        Check(verifier.VerifyAndConsume(ticket, claims, error, true, &genuine), "phone joins after refused attempts");
    }

    // Tickets that do not name an attested key are refused.
    {
        const std::string     ticket = issuer.Ticket("ticket-unbound", nullptr);
        SNeonAndroidJoinProof proof{Nonce(), {}};
        proof.signature = phone.SignJoin(proof.nonce, "ticket-unbound");
        Check(!verifier.VerifyAndConsume(ticket, claims, error, true, &proof), "Android ticket without cnf key is refused");
        const std::string plain = issuer.Ticket("ticket-plain", nullptr, false);
        Check(!verifier.VerifyAndConsume(plain, claims, error, true, &proof), "android-required refuses non-Android tickets");
    }

    Check(!CNeonIdentityTicketVerifier::VerifyAndroidKeyPossession(phone.x, phone.y, Nonce().substr(1), "j", phone.SignJoin(Nonce(), "j")),
          "short nonce is refused");

    if (failures)
        return EXIT_FAILURE;
    std::puts("Android ticket key binding: all checks passed");
    return EXIT_SUCCESS;
}
