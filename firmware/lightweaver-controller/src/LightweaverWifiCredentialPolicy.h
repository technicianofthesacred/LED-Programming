#pragma once

// A blank password field is not an instruction to erase the saved secret.
// Open-network conversion is explicit; another SSID never inherits a secret.
constexpr bool preserveSavedWifiPassword(bool sameNetwork, bool savedPassword,
                                         bool submittedPassword, bool clearPassword) {
  return sameNetwork && savedPassword && !submittedPassword && !clearPassword;
}

namespace lightweaver {

// Changing Wi-Fi over USB on a card that already works must never strand it.
// The previous credentials are kept in a separate slot until the new ones are
// proven, and put back if they fail. Only credentials that actually reached a
// station association are worth going back to: a never-joined network is not a
// fallback, it is the same unknown the owner is replacing.
constexpr bool wifiFallbackWorthKeeping(bool savedSsid, bool savedProven) {
  return savedSsid && savedProven;
}

enum class WifiFallbackStep {
  // Nothing was kept, or the attempt is still undecided: do nothing.
  Hold,
  // The new credentials reached an association: drop the kept ones.
  Discard,
  // The new credentials failed to join: put the kept ones back.
  Restore,
};

constexpr WifiFallbackStep wifiFallbackStep(bool kept, bool newAssociated, bool newJoinFailed) {
  return !kept ? WifiFallbackStep::Hold
       : newAssociated ? WifiFallbackStep::Discard
       : newJoinFailed ? WifiFallbackStep::Restore
       : WifiFallbackStep::Hold;
}

}  // namespace lightweaver
