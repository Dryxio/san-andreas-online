// Standalone parser tests. Compile with a C++17 or newer compiler.
#include "../../Server/mods/deathmatch/logic/PlayerPlatform.h"

#include <cassert>
#include <cstring>

namespace
{
    struct Suffix
    {
        int         bits;
        const char* bytes;
        int         reads = 0;

        int  GetNumberOfUnreadBits() const { return bits; }
        bool Read(char* out, int n)
        {
            assert(n == 4 && bits >= 32);
            ++reads;
            if (!bytes)
                return false;
            std::memcpy(out, bytes, n);
            return true;
        }
    };
}

int main()
{
    using namespace PlayerPlatform;
    for (int remaining = 0; remaining < 32; ++remaining)
    {
        Suffix padding{remaining, nullptr};
        assert(ReadHint(padding, 0x30, "1.7.0-9.29999.0") == Kind::Android);
        assert(ReadHint(padding, 0x3D, "1.6.0-9.29999.0") == Kind::Android);
        assert(ReadHint(padding, 0x42, "1.7.0-9.29999.0") == Kind::Desktop);
        assert(ReadHint(padding, 0x30, "1.7.0-9.29999.01") == Kind::Desktop);
        assert(ReadHint(padding, 0x42, "") == Kind::Unknown);
        assert(padding.reads == 0);
    }
    Suffix web{39, "NP\1\2"}, android{32, "NP\1\1"}, future{32, "NP\2\2"}, unknown{32, "NP\1\7"};
    Suffix unrelated{32, "ZZ\1\2"}, failed{32, nullptr};
    assert(ReadHint(web, 0x30, "1.7.0-9.29999.0") == Kind::Web && web.reads == 1);
    assert(ReadHint(android, 0x42, "") == Kind::Android);
    assert(ReadHint(future, 0x30, "1.7.0-9.29999.0") == Kind::Unknown);
    assert(ReadHint(unknown, 0x42, "") == Kind::Unknown);
    assert(ReadHint(unrelated, 0x42, "1.7") == Kind::Desktop);
    assert(ReadHint(failed, 0x42, "1.7") == Kind::Desktop);
    assert(std::string_view(Name(Kind::Web)) == "web");
    assert(std::string_view(Name(Kind::Android)) == "android");
    assert(std::string_view(Name(Kind::Desktop)) == "desktop");
    assert(std::string_view(Name(Kind::Unknown)) == "unknown");
}
