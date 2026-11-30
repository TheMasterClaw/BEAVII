// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

interface IPriceExchange {
    function price(address token) external view returns (uint256);
    function setPrices(address[] calldata tokens, uint256[] calldata prices) external;
}

/// @title PriceGuard
/// @notice Bounded front door to StockExchange.setPrices. The exchange is immutable and every ETF prices against it,
///         so instead of replacing it, this contract becomes its only authorized price agent and the protocol agent
///         key calls this one. Each token's price may move at most `maxMoveBps` away from its reference ("anchor")
///         price, and the anchor only resets to the live price once per `window`. A leaked agent key can therefore
///         walk a price by at most maxMoveBps per window, instead of setting any price and redeeming every vault.
///         Out-of-band updates are skipped (not reverted) so one outlier never blocks a batch; they emit PriceSkipped.
///         Real large moves (splits, crashes) are pushed by the exchange owner directly, then `resetAnchors`.
/// @dev Prices are USD with 8 decimals per whole token, as on the exchange.
contract PriceGuard is Ownable {
    uint256 internal constant BPS = 10_000;
    uint256 public constant MAX_MOVE_CAP_BPS = 5_000; // owner can loosen the band to at most ±50%
    uint256 public constant MIN_WINDOW = 1 hours;
    uint256 public constant MAX_WINDOW = 7 days;

    enum SkipReason {
        None,
        ZeroPrice,
        OutOfBand
    }

    struct Anchor {
        uint192 price;
        uint64 since;
    }

    IPriceExchange public immutable exchange;
    uint256 public maxMoveBps = 2_500; // ±25% from the anchor
    uint256 public window = 1 days;
    mapping(address => Anchor) public anchors;
    mapping(address => bool) public authorizedAgents;

    event PriceSkipped(address indexed token, uint256 anchor, uint256 proposed, SkipReason reason);
    event AnchorReset(address indexed token, uint256 price);
    event BoundsUpdated(uint256 maxMoveBps, uint256 window);
    event AgentUpdated(address indexed agent, bool authorized);

    error NotAgent();
    error LengthMismatch();
    error BadBounds();

    modifier onlyAgent() {
        if (msg.sender != owner() && !authorizedAgents[msg.sender]) revert NotAgent();
        _;
    }

    constructor(address exchange_, address agent_, address owner_) Ownable(owner_) {
        exchange = IPriceExchange(exchange_);
        if (agent_ != address(0)) {
            authorizedAgents[agent_] = true;
            emit AgentUpdated(agent_, true);
        }
    }

    // ------------------------------------------------------------------ admin

    function setAgentAuthorization(address agent, bool authorized) external onlyOwner {
        authorizedAgents[agent] = authorized;
        emit AgentUpdated(agent, authorized);
    }

    function setBounds(uint256 maxMoveBps_, uint256 window_) external onlyOwner {
        if (maxMoveBps_ == 0 || maxMoveBps_ > MAX_MOVE_CAP_BPS || window_ < MIN_WINDOW || window_ > MAX_WINDOW) {
            revert BadBounds();
        }
        maxMoveBps = maxMoveBps_;
        window = window_;
        emit BoundsUpdated(maxMoveBps_, window_);
    }

    /// @notice After the owner pushes a large legitimate move on the exchange directly, re-anchor to it.
    function resetAnchors(address[] calldata tokens) external onlyOwner {
        for (uint256 i; i < tokens.length; ++i) {
            uint256 p = exchange.price(tokens[i]);
            anchors[tokens[i]] = Anchor(uint192(p), uint64(block.timestamp));
            emit AnchorReset(tokens[i], p);
        }
    }

    // ------------------------------------------------------------------ agent

    /// @notice Forward every in-band price to the exchange. Returns how many were accepted.
    function setPrices(address[] calldata tokens, uint256[] calldata prices) external onlyAgent returns (uint256 accepted) {
        if (tokens.length != prices.length) revert LengthMismatch();
        address[] memory okTokens = new address[](tokens.length);
        uint256[] memory okPrices = new uint256[](tokens.length);
        for (uint256 i; i < tokens.length; ++i) {
            (SkipReason reason, uint256 anchor) = _check(tokens[i], prices[i]);
            if (reason != SkipReason.None) {
                emit PriceSkipped(tokens[i], anchor, prices[i], reason);
                continue;
            }
            okTokens[accepted] = tokens[i];
            okPrices[accepted] = prices[i];
            ++accepted;
        }
        if (accepted == 0) return 0;
        assembly {
            mstore(okTokens, accepted)
            mstore(okPrices, accepted)
        }
        exchange.setPrices(okTokens, okPrices);
    }

    // ------------------------------------------------------------------ views

    /// @notice The band an update for `token` must land in right now (0, 0 = no reference yet, any price accepted).
    function band(address token) external view returns (uint256 lo, uint256 hi) {
        uint256 a = _anchorNow(token);
        if (a == 0) return (0, 0);
        return ((a * (BPS - maxMoveBps)) / BPS, (a * (BPS + maxMoveBps)) / BPS);
    }

    // ------------------------------------------------------------------ internal

    function _anchorNow(address token) internal view returns (uint256) {
        Anchor memory a = anchors[token];
        if (a.since == 0 || block.timestamp - a.since >= window) return exchange.price(token);
        return a.price;
    }

    function _check(address token, uint256 p) internal returns (SkipReason, uint256) {
        if (p == 0) return (SkipReason.ZeroPrice, 0);
        Anchor storage a = anchors[token];
        if (a.since == 0 || block.timestamp - a.since >= window) {
            a.price = uint192(exchange.price(token));
            a.since = uint64(block.timestamp);
        }
        uint256 ref = a.price;
        if (p > type(uint192).max) return (SkipReason.OutOfBand, ref);
        // First price for a token: nothing to compare against (a vault can't hold an unpriced token, so this can't
        // revalue existing holdings). It becomes the anchor at once, so later updates in this window are bounded.
        if (ref == 0) {
            a.price = uint192(p);
            return (SkipReason.None, 0);
        }
        if (p * BPS < ref * (BPS - maxMoveBps) || p * BPS > ref * (BPS + maxMoveBps)) return (SkipReason.OutOfBand, ref);
        return (SkipReason.None, ref);
    }
}
