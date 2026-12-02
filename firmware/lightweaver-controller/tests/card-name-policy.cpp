#include <cassert>
#include <cstring>
#include <string>
#include "../src/LightweaverCardNamePolicy.h"
#include "../src/LightweaverWifiCredentialPolicy.h"

using namespace lightweaver;

static CardNameResult check(const std::string& text, std::string* trimmed = nullptr) {
  std::size_t start = 0, length = 0;
  CardNameResult result = validateCardName(text.data(), text.size(), start, length);
  if (trimmed) *trimmed = text.substr(start, length);
  return result;
}

int main() {
  std::string trimmed;
  assert(check("", &trimmed) == CardNameResult::ok && trimmed.empty());
  assert(check("   ", &trimmed) == CardNameResult::ok && trimmed.empty());
  assert(check("  Hallway wall ", &trimmed) == CardNameResult::ok && trimmed == "Hallway wall");
  // 32 bytes is the limit; the trimmed length is what counts.
  assert(check(std::string(32, 'a')) == CardNameResult::ok);
  assert(check(std::string(33, 'a')) == CardNameResult::tooLong);
  assert(check(" " + std::string(32, 'a') + " ") == CardNameResult::ok);
  // 16 two-byte characters are exactly 32 bytes; one more is too long.
  std::string accents;
  for (int i = 0; i < 16; i++) accents += "\xC3\xA9";
  assert(check(accents) == CardNameResult::ok);
  assert(check(accents + "a") == CardNameResult::tooLong);
  assert(check("Caf\xC3\xA9") == CardNameResult::ok);
  assert(check("\xE2\x9C\xA8 stars \xF0\x9F\x8C\x9F") == CardNameResult::ok);
  // Controls and invisible formatting are not printable.
  assert(check("a\nb") == CardNameResult::invalid);
  assert(check("a\tb") == CardNameResult::invalid);
  assert(check(std::string("a\0b", 3)) == CardNameResult::invalid);
  assert(check("a\x7F") == CardNameResult::invalid);
  assert(check("a\xC2\x85") == CardNameResult::invalid);            // U+0085
  assert(check("\xE2\x80\xA8") == CardNameResult::invalid);          // line separator
  assert(check("\xE2\x80\xAE" "x") == CardNameResult::invalid);     // right-to-left override
  assert(check("\xE2\x81\xA6" "x") == CardNameResult::invalid);     // isolate
  assert(check("\xEF\xBB\xBF" "x") == CardNameResult::invalid);     // byte order mark
  // Malformed UTF-8: lone continuation, truncated, overlong, surrogate, too large.
  assert(check("\x80") == CardNameResult::invalid);
  assert(check("\xC3") == CardNameResult::invalid);
  assert(check("\xC0\xAF") == CardNameResult::invalid);
  assert(check("\xED\xA0\x80") == CardNameResult::invalid);
  assert(check("\xF4\x90\x80\x80") == CardNameResult::invalid);
  assert(check("\xFF") == CardNameResult::invalid);

  // Bounded copies never end in half a character.
  const char* text = "ab\xC3\xA9" "cd";  // a b e-acute c d (6 bytes)
  assert(utf8BoundedLength(text, 6, 48) == 6);
  assert(utf8BoundedLength(text, 6, 3) == 2);   // cut inside e-acute backs up
  assert(utf8BoundedLength(text, 6, 4) == 4);
  assert(utf8BoundedLength(text, 6, 0) == 0);
  assert(utf8BoundedLength(nullptr, 6, 4) == 0);
  const char* emoji = "a\xF0\x9F\x8C\x9F";    // a + 4-byte star
  assert(utf8BoundedLength(emoji, 5, 4) == 1);
  assert(utf8BoundedLength(emoji, 5, 5) == 5);

  // Wi-Fi fallback policy.
  assert(wifiFallbackWorthKeeping(true, true));
  assert(!wifiFallbackWorthKeeping(true, false));
  assert(!wifiFallbackWorthKeeping(false, true));
  assert(wifiFallbackStep(false, false, true) == WifiFallbackStep::Hold);
  assert(wifiFallbackStep(false, true, false) == WifiFallbackStep::Hold);
  assert(wifiFallbackStep(true, false, false) == WifiFallbackStep::Hold);
  assert(wifiFallbackStep(true, true, false) == WifiFallbackStep::Discard);
  assert(wifiFallbackStep(true, false, true) == WifiFallbackStep::Restore);
  assert(wifiFallbackStep(true, true, true) == WifiFallbackStep::Discard);  // an association always wins
  return 0;
}
