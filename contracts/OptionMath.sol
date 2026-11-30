// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title OptionMath
/// @notice Black-Scholes pricing in 18-decimal fixed point ("wad"). Mirrored in src/lib/options-math.ts, which must
///         stay formula-for-formula identical so the UI shows the prices the contract charges.
/// @dev Normal CDF uses Abramowitz & Stegun 26.2.17 (absolute error < 7.5e-8), which is far below the pool spread.
library OptionMath {
    int256 internal constant WAD = 1e18;
    int256 internal constant LN2 = 693_147_180_559_945_309; // ln(2)
    int256 internal constant INV_SQRT_2PI = 398_942_280_401_432_678; // 1/sqrt(2*pi)
    uint256 internal constant YEAR = 365 days;

    error LnOfNonPositive();
    error ExpOverflow();

    /// @notice Natural log of a positive wad.
    function lnWad(int256 x) internal pure returns (int256) {
        if (x <= 0) revert LnOfNonPositive();
        uint256 y = uint256(x);
        int256 k;
        // Normalise y into [1, 2) so ln(x) = k*ln2 + ln(y).
        uint256 lg = Math.log2(y);
        if (lg >= 60) {
            uint256 s = lg - 59;
            y >>= s;
            k = int256(s);
        } else if (lg < 59) {
            uint256 s = 59 - lg;
            y <<= s;
            k = -int256(s);
        }
        while (y >= 2e18) {
            y >>= 1;
            ++k;
        }
        while (y < 1e18) {
            y <<= 1;
            --k;
        }
        // ln(y) = 2 * atanh(z), z = (y-1)/(y+1) in [0, 1/3): 2 * (z + z^3/3 + z^5/5 + ...)
        int256 z = ((int256(y) - WAD) * WAD) / (int256(y) + WAD);
        int256 z2 = (z * z) / WAD;
        int256 term = z;
        int256 sum = z;
        for (int256 n = 3; term != 0; n += 2) {
            term = (term * z2) / WAD;
            sum += term / n;
        }
        return k * LN2 + 2 * sum;
    }

    /// @notice e^x for a wad x. Underflows to 0 below -42, reverts above 130.
    function expWad(int256 x) internal pure returns (int256) {
        if (x < -42 * WAD) return 0;
        if (x > 130 * WAD) revert ExpOverflow();
        if (x < 0) return (WAD * WAD) / expWad(-x);
        int256 k = x / LN2;
        int256 r = x - k * LN2; // [0, ln2)
        int256 term = WAD;
        int256 sum = WAD;
        for (int256 i = 1; term != 0; ++i) {
            term = (term * r) / (WAD * i);
            sum += term;
        }
        return int256(uint256(sum) << uint256(k));
    }

    function sqrtWad(uint256 x) internal pure returns (uint256) {
        return Math.sqrt(x * 1e18);
    }

    /// @notice Standard normal CDF of a wad.
    function ncdf(int256 x) internal pure returns (int256) {
        if (x > 40 * WAD) return WAD;
        if (x < -40 * WAD) return 0;
        int256 ax = x < 0 ? -x : x;
        int256 t = (WAD * WAD) / (WAD + (231_641_900_000_000_000 * ax) / WAD);
        int256 poly = 1_330_274_429_000_000_000;
        poly = -1_821_255_978_000_000_000 + (t * poly) / WAD;
        poly = 1_781_477_937_000_000_000 + (t * poly) / WAD;
        poly = -356_563_782_000_000_000 + (t * poly) / WAD;
        poly = 319_381_530_000_000_000 + (t * poly) / WAD;
        poly = (t * poly) / WAD;
        int256 pdf = (INV_SQRT_2PI * expWad(-(ax * ax) / (2 * WAD))) / WAD;
        int256 upper = WAD - (pdf * poly) / WAD; // N(|x|)
        return x < 0 ? WAD - upper : upper;
    }

    /// @notice Black-Scholes call value per unit of underlying. All inputs and the result are wads.
    /// @param spot underlying price (USD)  @param strike strike (USD)  @param vol annualised volatility (0.5e18 = 50%)
    /// @param t time to expiry in years    @param rate annual risk-free rate
    function call(uint256 spot, uint256 strike, uint256 vol, uint256 t, uint256 rate) internal pure returns (uint256) {
        if (t == 0 || vol == 0) return spot > strike ? spot - strike : 0;
        int256 df = expWad(-int256((rate * t) / 1e18));
        int256 vst = int256((vol * sqrtWad(t)) / 1e18);
        if (vst == 0) {
            int256 fwdIntrinsic = int256(spot) - (int256(strike) * df) / WAD;
            return fwdIntrinsic > 0 ? uint256(fwdIntrinsic) : 0;
        }
        int256 drift = int256(((rate + (vol * vol) / 2e18) * t) / 1e18);
        int256 d1 = ((lnWad((int256(spot) * WAD) / int256(strike)) + drift) * WAD) / vst;
        int256 d2 = d1 - vst;
        int256 v = (int256(spot) * ncdf(d1)) / WAD - (((int256(strike) * df) / WAD) * ncdf(d2)) / WAD;
        return v > 0 ? uint256(v) : 0;
    }

    /// @notice Put value via put-call parity on the call above.
    function put(uint256 spot, uint256 strike, uint256 vol, uint256 t, uint256 rate) internal pure returns (uint256) {
        if (t == 0 || vol == 0) return strike > spot ? strike - spot : 0;
        int256 df = expWad(-int256((rate * t) / 1e18));
        int256 v = int256(call(spot, strike, vol, t, rate)) - int256(spot) + (int256(strike) * df) / WAD;
        return v > 0 ? uint256(v) : 0;
    }

    /// @notice Value of an option whose payout is capped at `strike` per unit:
    ///         call  -> min(max(S-K, 0), K)  = C(K) - C(2K)   (a K / 2K call spread)
    ///         put   -> max(K-S, 0)          = P(K)           (already bounded by K)
    function cappedValue(bool isCall, uint256 spot, uint256 strike, uint256 vol, uint256 t, uint256 rate)
        internal
        pure
        returns (uint256)
    {
        if (!isCall) return put(spot, strike, vol, t, rate);
        uint256 a = call(spot, strike, vol, t, rate);
        uint256 b = call(spot, 2 * strike, vol, t, rate);
        uint256 v = a > b ? a - b : 0;
        return v > strike ? strike : v;
    }

    /// @notice Payout per unit at a settlement price, capped at the strike.
    function payout(bool isCall, uint256 settle, uint256 strike) internal pure returns (uint256 p) {
        if (isCall) {
            p = settle > strike ? settle - strike : 0;
            if (p > strike) p = strike;
        } else {
            p = strike > settle ? strike - settle : 0;
        }
    }
}
