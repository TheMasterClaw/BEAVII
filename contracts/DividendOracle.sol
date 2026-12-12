// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

interface IDividendPriceSource {
    function price(address token) external view returns (uint256);
}

/// @title DividendOracle
/// @notice Mirrors the cash dividends of each stock token's underlying share onto Base Sepolia. The protocol agent posts
///         each dividend once (per-token amount and ex-date). Real Coinbase stock tokens reinvest dividends by raising
///         their multiplier, so the value is already in the token price; an ITF on the Distribute policy uses this
///         index to sell that dividend's worth of its holding and pay it to holders as cash (see StockBasketVault).
///
///         A post can therefore only force a value-neutral sale, but it is still bounded. It is skipped (not reverted,
///         so one bad row never blocks a batch) unless:
///         - the ex-date is in the past, at most MAX_BACKDATE old, and at least MIN_GAP after the token's last one;
///         - the amount is at most `maxYieldBps` of the token's current exchange price.
///         A larger real (special) dividend needs the owner to raise maxYieldBps, up to MAX_YIELD_CAP_BPS, first.
/// @dev Amounts and the index are USD with 8 decimals per whole token, the exchange price convention.
contract DividendOracle is Ownable {
    uint256 internal constant BPS = 10_000;
    uint256 public constant MAX_YIELD_CAP_BPS = 2_500;
    uint256 public constant MIN_GAP = 20 days; // monthly payers are ~30 days apart
    uint256 public constant MAX_BACKDATE = 30 days;

    enum SkipReason {
        None,
        ZeroAmount,
        BadExDate,
        TooLarge
    }

    IDividendPriceSource public immutable exchange;
    uint256 public maxYieldBps = 500; // one dividend <= 5% of the price
    mapping(address => uint256) public dividendIndex; // cumulative per-token dividends, 8 decimals
    mapping(address => uint256) public lastExDate;
    mapping(address => bool) public authorizedAgents;

    event DividendPosted(address indexed token, uint256 amountPerToken, uint256 exDate, uint256 index);
    event DividendSkipped(address indexed token, uint256 amountPerToken, uint256 exDate, SkipReason reason);
    event MaxYieldUpdated(uint256 bps);
    event AgentUpdated(address indexed agent, bool authorized);

    error NotAgent();
    error LengthMismatch();
    error BadBounds();

    modifier onlyAgent() {
        if (msg.sender != owner() && !authorizedAgents[msg.sender]) revert NotAgent();
        _;
    }

    constructor(address exchange_, address agent_, address owner_) Ownable(owner_) {
        exchange = IDividendPriceSource(exchange_);
        if (agent_ != address(0)) {
            authorizedAgents[agent_] = true;
            emit AgentUpdated(agent_, true);
        }
    }

    function setAgentAuthorization(address agent, bool authorized) external onlyOwner {
        authorizedAgents[agent] = authorized;
        emit AgentUpdated(agent, authorized);
    }

    function setMaxYieldBps(uint256 bps) external onlyOwner {
        if (bps == 0 || bps > MAX_YIELD_CAP_BPS) revert BadBounds();
        maxYieldBps = bps;
        emit MaxYieldUpdated(bps);
    }

    /// @notice Post dividends. Returns how many were accepted.
    function postDividends(address[] calldata tokens, uint256[] calldata amountsPerToken, uint256[] calldata exDates)
        external
        onlyAgent
        returns (uint256 accepted)
    {
        if (tokens.length != amountsPerToken.length || tokens.length != exDates.length) revert LengthMismatch();
        for (uint256 i; i < tokens.length; ++i) {
            (address t, uint256 amt, uint256 ex) = (tokens[i], amountsPerToken[i], exDates[i]);
            SkipReason r = check(t, amt, ex);
            if (r != SkipReason.None) {
                emit DividendSkipped(t, amt, ex, r);
                continue;
            }
            lastExDate[t] = ex;
            dividendIndex[t] += amt;
            ++accepted;
            emit DividendPosted(t, amt, ex, dividendIndex[t]);
        }
    }

    /// @notice Why a post would be skipped right now (None = it would be accepted).
    function check(address token, uint256 amountPerToken, uint256 exDate) public view returns (SkipReason) {
        if (amountPerToken == 0) return SkipReason.ZeroAmount;
        uint256 last = lastExDate[token];
        if (exDate > block.timestamp || exDate + MAX_BACKDATE < block.timestamp || (last != 0 && exDate < last + MIN_GAP)) {
            return SkipReason.BadExDate;
        }
        if (amountPerToken * BPS > exchange.price(token) * maxYieldBps) return SkipReason.TooLarge;
        return SkipReason.None;
    }
}
