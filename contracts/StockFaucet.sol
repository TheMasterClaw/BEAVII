// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

interface IFaucetExchange {
    function cashToken() external view returns (address);
    function isListed(address token) external view returns (bool);
    function checkedPrice(address token) external view returns (uint256);
}

interface IMintableToken {
    function decimals() external view returns (uint8);
    function mint(address to, uint256 amount) external; // requires MINT_ROLE
}

/// @title StockFaucet
/// @notice Testnet faucet that holds MINT_ROLE on tUSDC and the stock tokens, so the web server's agent key doesn't.
///         The agent key can only call `drip`, which is capped onchain: one claim per address per `cooldown`,
///         at most `maxDripsPerDay` claims a day, a fixed tUSDC amount, and a stock drip sized from the exchange's
///         checked price (never an off-chain quote). A leaked agent key can mint at most
///         maxDripsPerDay × (cashDrip + stockDripUsd) a day, instead of any amount.
contract StockFaucet is Ownable {
    uint256 public constant MAX_CASH_DRIP_WHOLE = 10_000; // tUSDC per claim, at most
    uint256 public constant MAX_STOCK_DRIP_USD8 = 1_000e8; // $1,000 of stock per claim, at most
    uint256 public constant MAX_DRIPS_PER_DAY = 5_000;
    uint256 public constant MIN_COOLDOWN = 1 hours;

    IFaucetExchange public immutable exchange;
    IMintableToken public immutable cash;
    uint256 internal immutable cashUnit;

    uint256 public cashDrip; // in cash-token units
    uint256 public stockDripUsd8 = 250e8;
    uint256 public cooldown = 6 hours;
    uint256 public maxDripsPerDay = 500;

    mapping(address => bool) public authorizedAgents;
    mapping(address => uint256) public lastDrip;
    uint256 public currentDay;
    uint256 public dripsToday;

    event Dripped(address indexed to, uint256 cashAmount, address indexed stock, uint256 stockAmount);
    event LimitsUpdated(uint256 cashDrip, uint256 stockDripUsd8, uint256 cooldown, uint256 maxDripsPerDay);
    event AgentUpdated(address indexed agent, bool authorized);

    error NotAgent();
    error Cooldown(uint256 retryAt);
    error DailyCapReached();
    error NotListed(address token);
    error BadLimits();

    modifier onlyAgent() {
        if (msg.sender != owner() && !authorizedAgents[msg.sender]) revert NotAgent();
        _;
    }

    constructor(address exchange_, address agent_, address owner_) Ownable(owner_) {
        exchange = IFaucetExchange(exchange_);
        cash = IMintableToken(IFaucetExchange(exchange_).cashToken());
        cashUnit = 10 ** cash.decimals();
        cashDrip = 1_000 * cashUnit;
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

    function setLimits(uint256 cashDrip_, uint256 stockDripUsd8_, uint256 cooldown_, uint256 maxDripsPerDay_) external onlyOwner {
        if (
            cashDrip_ > MAX_CASH_DRIP_WHOLE * cashUnit || stockDripUsd8_ > MAX_STOCK_DRIP_USD8 || cooldown_ < MIN_COOLDOWN
                || maxDripsPerDay_ > MAX_DRIPS_PER_DAY
        ) revert BadLimits();
        cashDrip = cashDrip_;
        stockDripUsd8 = stockDripUsd8_;
        cooldown = cooldown_;
        maxDripsPerDay = maxDripsPerDay_;
        emit LimitsUpdated(cashDrip_, stockDripUsd8_, cooldown_, maxDripsPerDay_);
    }

    // ------------------------------------------------------------------ agent

    /// @notice Mint `cashDrip` tUSDC to `to`, plus `stockDripUsd8` worth of `stock` (address(0) = cash only).
    function drip(address to, address stock) external onlyAgent returns (uint256 stockAmount) {
        uint256 last = lastDrip[to];
        if (last != 0 && block.timestamp < last + cooldown) revert Cooldown(last + cooldown);
        uint256 day = block.timestamp / 1 days;
        if (day != currentDay) {
            currentDay = day;
            dripsToday = 0;
        }
        if (dripsToday >= maxDripsPerDay) revert DailyCapReached();
        ++dripsToday;
        lastDrip[to] = block.timestamp;

        cash.mint(to, cashDrip);
        if (stock != address(0)) {
            if (!exchange.isListed(stock)) revert NotListed(stock);
            // value(8d) = amount * price(8d) / 10^dec  ->  amount = value * 10^dec / price. Reverts on a stale price.
            stockAmount = (stockDripUsd8 * 10 ** IMintableToken(stock).decimals()) / exchange.checkedPrice(stock);
            if (stockAmount > 0) IMintableToken(stock).mint(to, stockAmount);
        }
        emit Dripped(to, cashDrip, stock, stockAmount);
    }

    /// @notice When `to` can claim again (0 = now).
    function nextDripAt(address to) external view returns (uint256) {
        uint256 last = lastDrip[to];
        return last == 0 || block.timestamp >= last + cooldown ? 0 : last + cooldown;
    }
}
