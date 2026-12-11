/*****************************************************************************
 *
 *  PROJECT:     Multi Theft Auto v1.0
 *  LICENSE:     See LICENSE in the top level directory
 *  FILE:        mods/deathmatch/logic/CNeonIdentityTicket.h
 *  PURPOSE:     Neon Identity connection-ticket verification
 *
 *  Multi Theft Auto is available from https://www.multitheftauto.com/
 *
 *****************************************************************************/

#pragma once

#include <ctime>
#include <string>
#include <unordered_map>

struct SNeonIdentityClaims
{
    std::string accountId;
    std::string discordId;
    std::string serverEndpoint;
    std::string ticketId;
    std::time_t expiresAt{};
    bool        isAndroid{false};
};

// Proof that the joining client holds the hardware key attested when the
// Android ticket was issued. The server issues a fresh nonce per connection;
// the client returns an ASN.1 DER ECDSA P-256/SHA-256 signature over
// "neon-android-join-v1", one zero byte, the 32-byte nonce and the ticket jti.
struct SNeonAndroidJoinProof
{
    std::string nonce;
    std::string signature;
};

class CNeonIdentityTicketVerifier
{
public:
    static bool IsValidAccountId(const std::string& accountId) noexcept;
    static bool IsValidDiscordId(const std::string& discordId) noexcept;

    bool Configure(const std::string& issuer, const std::string& audience, const std::string& keyId, const std::string& publicKeyBase64Url, std::string& error);
    bool ConfigureOfficial(const std::string& audience, std::string& error);
    void SetExpectedEndpoint(std::string endpoint) { m_expectedEndpoint = std::move(endpoint); }
    bool VerifyAndConsume(const std::string& ticket, SNeonIdentityClaims& claims, std::string& error, bool requireAndroidAdmission = false,
                          const SNeonAndroidJoinProof* androidProof = nullptr);

    static constexpr std::size_t ANDROID_JOIN_NONCE_LENGTH = 32;
    static constexpr std::size_t MAX_ANDROID_JOIN_SIGNATURE_LENGTH = 80;
    static std::string           AndroidJoinMessage(const std::string& nonce, const std::string& ticketId);
    // x and y are the raw 32-byte P-256 coordinates from the ticket's cnf.jwk.
    static bool VerifyAndroidKeyPossession(const std::string& x, const std::string& y, const std::string& nonce, const std::string& ticketId,
                                           const std::string& derSignature) noexcept;

private:
    void PruneReplayCache(std::time_t now);

    std::string                                  m_issuer;
    std::string                                  m_audience;
    std::unordered_map<std::string, std::string> m_publicKeys;
    std::string                                  m_expectedEndpoint;
    std::unordered_map<std::string, time_t>      m_consumedTickets;
};
