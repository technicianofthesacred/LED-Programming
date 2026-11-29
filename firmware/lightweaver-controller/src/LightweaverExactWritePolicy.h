#pragma once

#include <cstring>

namespace lightweaver {

constexpr int kExactWriteProtocolVersion = 1;

enum class ExactWriteResult { accepted, identityRequired, wrongCard, wrongBoot };

inline ExactWriteResult exactWriteIdentity(
    const char* expectedCardId, const char* expectedBootId,
    const char* cardId, const char* bootId) {
  if (!expectedCardId || !*expectedCardId || !expectedBootId || !*expectedBootId ||
      !cardId || !*cardId || !bootId || !*bootId) {
    return ExactWriteResult::identityRequired;
  }
  if (std::strcmp(expectedCardId, cardId) != 0) return ExactWriteResult::wrongCard;
  if (std::strcmp(expectedBootId, bootId) != 0) return ExactWriteResult::wrongBoot;
  return ExactWriteResult::accepted;
}

}  // namespace lightweaver
