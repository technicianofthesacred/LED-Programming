#pragma once

#include <cstddef>
#include <cstdint>

// The card's own name. It is NOT the project name: the project (and its piece
// name) is replaced whenever the owner saves or clears a project, while the card
// is the physical thing on the wall and keeps its name through all of that.
// Arduino-free so the exact rules run in host tests.
namespace lightweaver {

constexpr std::size_t kCardNameMaxBytes = 32;
constexpr std::uint8_t kCardNameVersion = 1;
// The card page relays a card-name write for Studio (bridge message `card-name`).
constexpr std::uint8_t kCardNameBridgeVersion = 1;

enum class CardNameResult { ok, tooLong, invalid };

// Bytes of `text` (at most maxBytes) that end on a UTF-8 character boundary, so
// a bounded copy of a name never ends in half a character.
inline std::size_t utf8BoundedLength(const char* text, std::size_t length, std::size_t maxBytes) {
  if (!text) return 0;
  std::size_t n = length < maxBytes ? length : maxBytes;
  if (n == length) return n;
  // The byte just past the cut must not be a continuation byte.
  while (n > 0 && (static_cast<unsigned char>(text[n]) & 0xC0) == 0x80) n--;
  return n;
}

// Decodes one UTF-8 character. Returns its byte length, or 0 when malformed
// (truncated, overlong, a surrogate, or beyond U+10FFFF).
inline std::size_t decodeUtf8(const unsigned char* s, std::size_t left, std::uint32_t& cp) {
  if (!left) return 0;
  if (s[0] < 0x80) { cp = s[0]; return 1; }
  std::size_t need = 0;
  std::uint32_t min = 0;
  if ((s[0] & 0xE0) == 0xC0) { need = 2; cp = s[0] & 0x1F; min = 0x80; }
  else if ((s[0] & 0xF0) == 0xE0) { need = 3; cp = s[0] & 0x0F; min = 0x800; }
  else if ((s[0] & 0xF8) == 0xF0) { need = 4; cp = s[0] & 0x07; min = 0x10000; }
  else return 0;
  if (left < need) return 0;
  for (std::size_t i = 1; i < need; i++) {
    if ((s[i] & 0xC0) != 0x80) return 0;
    cp = (cp << 6) | (s[i] & 0x3F);
  }
  if (cp < min || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return 0;
  return need;
}

// Controls and invisible formatting that would make a name unreadable or
// misleading on a screen: C0, DEL, C1, line and paragraph separators, and the
// bidirectional override and isolate controls.
inline bool cardNameForbiddenCodePoint(std::uint32_t cp) {
  if (cp < 0x20 || cp == 0x7F) return true;
  if (cp >= 0x80 && cp <= 0x9F) return true;
  if (cp == 0x2028 || cp == 0x2029) return true;
  if (cp >= 0x202A && cp <= 0x202E) return true;
  if (cp >= 0x2066 && cp <= 0x2069) return true;
  if (cp == 0x200B || cp == 0x200E || cp == 0x200F || cp == 0xFEFF) return true;
  return false;
}

// Validates a submitted name. Leading and trailing ASCII spaces are trimmed;
// the trimmed range is returned through start/outLength. An empty result is
// allowed and means "no name".
inline CardNameResult validateCardName(const char* text, std::size_t length,
                                       std::size_t& start, std::size_t& outLength) {
  start = 0;
  outLength = 0;
  if (!text) return CardNameResult::ok;
  std::size_t begin = 0, end = length;
  while (begin < end && text[begin] == ' ') begin++;
  while (end > begin && text[end - 1] == ' ') end--;
  if (end - begin > kCardNameMaxBytes) return CardNameResult::tooLong;
  const unsigned char* bytes = reinterpret_cast<const unsigned char*>(text);
  for (std::size_t i = begin; i < end;) {
    std::uint32_t cp = 0;
    std::size_t used = decodeUtf8(bytes + i, end - i, cp);
    if (!used || cardNameForbiddenCodePoint(cp)) return CardNameResult::invalid;
    i += used;
  }
  start = begin;
  outLength = end - begin;
  return CardNameResult::ok;
}

}  // namespace lightweaver
