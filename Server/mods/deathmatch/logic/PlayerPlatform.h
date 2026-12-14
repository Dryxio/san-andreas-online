/*****************************************************************************
 *
 *  PROJECT:     Multi Theft Auto v1.0
 *  LICENSE:     See LICENSE in the top level directory
 *  PURPOSE:     Informational client platform hints for server-side scripts
 *
 *****************************************************************************/

#pragma once

#include <string_view>

// Untrusted client metadata for UI only. Never use this for admission,
// authentication, privileges or selecting the network layout.
namespace PlayerPlatform
{
    enum class Kind : unsigned char
    {
        Unknown,
        Desktop,
        Android,
        Web
    };

    constexpr const char* Name(Kind kind)
    {
        switch (kind)
        {
            case Kind::Desktop:
                return "desktop";
            case Kind::Android:
                return "android";
            case Kind::Web:
                return "web";
            default:
                return "unknown";
        }
    }

    // NP, extension version 1, platform byte. This optional suffix follows
    // the entire ticket, including the length prefix for an empty ticket.
    template <typename Stream>
    Kind ReadHint(Stream& stream, unsigned short bitStreamVersion, std::string_view version)
    {
        if (stream.GetNumberOfUnreadBits() >= 32)
        {
            char data[4]{};
            if (stream.Read(data, sizeof(data)) && data[0] == 'N' && data[1] == 'P')
            {
                if (data[2] != 1)
                    return Kind::Unknown;
                if (data[3] == 1)
                    return Kind::Android;
                if (data[3] == 2)
                    return Kind::Web;
                return Kind::Unknown;
            }
        }
        // Do not classify ordinary desktop builds by a substring match.
        if ((bitStreamVersion == 0x0030 && version == "1.7.0-9.29999.0") || (bitStreamVersion == 0x003D && version == "1.6.0-9.29999.0"))
            return Kind::Android;
        return version.empty() ? Kind::Unknown : Kind::Desktop;
    }
}
