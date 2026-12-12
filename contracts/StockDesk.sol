// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

interface IDeskExchange {
    function cashToken() external view returns (address);
    function isListed(address token) external view returns (bool);
    function checkedPrice(address token) external view returns (uint256);
    function priceUpdatedAt(address token) external view returns (uint256);
    function mint(address token, address to, uint256 amount) external;
    function burn(address token, uint256 amount) external;
}

interface IDeskToken {
    function decimals() external view returns (uint8);
}

/// @title StockDesk
/// @notice Lets anyone buy and sell the listed test stock tokens for tUSDC at the StockExchange's onchain price.
///         The exchange registers this desk as a "vault", so it issues and retires tokens the same way an ITF does:
///         - buy:  the trader's tUSDC goes to the exchange and is burned; the stock is minted to the trader.
///         - sell: the trader's stock goes to the exchange and is burned; tUSDC is minted to the trader.
///         The desk never holds balances. Trades revert on a stale price (exchange.checkedPrice) and take a minimum
///         output so a price push between quote and execution can't fill the trader worse than they agreed to.
///         An optional fee (at most 1%, rounded up) is paid in tUSDC to the treasury.
///
///         Freshness: the exchange accepts prices up to its maxPriceAge (days), which is fine for valuing ITFs but not for
///         trading against: the real price is public, so a stale onchain price is a free option (buy before the next
///         push, sell after it), and here the cash side is minted. The desk therefore only trades on prices pushed in
///         the last `maxPriceAge` (default 2 hours, so the price agent must push at least hourly); between pushes
///         that are further apart, trading pauses on its own.
/// @dev Prices are USD with 8 decimals per whole token; tUSDC is treated as $1.
contract StockDesk is Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_FEE_BPS = 100;
    uint256 public constant MIN_PRICE_AGE = 5 minutes;
    uint256 public constant MAX_PRICE_AGE = 1 days;
    uint256 internal constant BPS = 10_000;

    IDeskExchange public immutable exchange;
    address public immutable cashToken;
    uint256 internal immutable cashUnit;

    uint256 public feeBps;
    address public treasury;
    uint256 public maxPriceAge = 2 hours;

    event Bought(address indexed trader, address indexed stock, uint256 cashIn, uint256 stockOut, uint256 fee, uint256 price);
    event Sold(address indexed trader, address indexed stock, uint256 stockIn, uint256 cashOut, uint256 fee, uint256 price);
    event FeeUpdated(uint256 feeBps, address treasury);
    event MaxPriceAgeUpdated(uint256 maxPriceAge);

    error NotListed(address token);
    error ZeroAmount();
    error Slippage(uint256 out, uint256 minOut);
    error FeeTooHigh();
    error StalePrice(address token);
    error BadPriceAge();

    constructor(address exchange_, address treasury_, uint256 feeBps_, address owner_) Ownable(owner_) {
        exchange = IDeskExchange(exchange_);
        cashToken = IDeskExchange(exchange_).cashToken();
        cashUnit = 10 ** IDeskToken(cashToken).decimals();
        _setFee(feeBps_, treasury_);
    }

    // ------------------------------------------------------------------ admin

    function setFee(uint256 feeBps_, address treasury_) external onlyOwner {
        _setFee(feeBps_, treasury_);
    }

    /// @notice How old a price may be for the desk to trade on it. Bounded so the owner can't reopen days-old prices.
    function setMaxPriceAge(uint256 age) external onlyOwner {
        if (age < MIN_PRICE_AGE || age > MAX_PRICE_AGE) revert BadPriceAge();
        maxPriceAge = age;
        emit MaxPriceAgeUpdated(age);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function _setFee(uint256 feeBps_, address treasury_) internal {
        if (feeBps_ > MAX_FEE_BPS || (feeBps_ > 0 && treasury_ == address(0))) revert FeeTooHigh();
        feeBps = feeBps_;
        treasury = treasury_;
        emit FeeUpdated(feeBps_, treasury_);
    }

    // ------------------------------------------------------------------ trading

    /// @notice Spend `cashIn` tUSDC (fee included) on `stock`. Needs a tUSDC allowance for this desk.
    function buy(address stock, uint256 cashIn, uint256 minStockOut) external nonReentrant whenNotPaused returns (uint256 stockOut) {
        if (cashIn == 0) revert ZeroAmount();
        (uint256 out, uint256 fee, uint256 p) = quoteBuy(stock, cashIn);
        if (out == 0 || out < minStockOut) revert Slippage(out, minStockOut);
        stockOut = out;

        if (fee > 0) IERC20(cashToken).safeTransferFrom(msg.sender, treasury, fee);
        uint256 net = cashIn - fee;
        IERC20(cashToken).safeTransferFrom(msg.sender, address(exchange), net);
        exchange.burn(cashToken, net);
        exchange.mint(stock, msg.sender, stockOut);
        emit Bought(msg.sender, stock, cashIn, stockOut, fee, p);
    }

    /// @notice Sell `stockIn` of `stock` for tUSDC (fee already taken out). Needs a stock allowance for this desk.
    function sell(address stock, uint256 stockIn, uint256 minCashOut) external nonReentrant whenNotPaused returns (uint256 cashOut) {
        if (stockIn == 0) revert ZeroAmount();
        (uint256 out, uint256 fee, uint256 p) = quoteSell(stock, stockIn);
        if (out == 0 || out < minCashOut) revert Slippage(out, minCashOut);
        cashOut = out;

        IERC20(stock).safeTransferFrom(msg.sender, address(exchange), stockIn);
        exchange.burn(stock, stockIn);
        exchange.mint(cashToken, msg.sender, cashOut);
        if (fee > 0) exchange.mint(cashToken, treasury, fee);
        emit Sold(msg.sender, stock, stockIn, cashOut, fee, p);
    }

    // ------------------------------------------------------------------ quotes

    /// @notice Stock received for `cashIn` tUSDC, the fee taken from it, and the price used. Reverts on a price older
    ///         than maxPriceAge.
    function quoteBuy(address stock, uint256 cashIn) public view returns (uint256 stockOut, uint256 fee, uint256 price) {
        price = _price(stock);
        // Rounded up, so splitting a trade into dust-sized pieces can't skip the fee.
        fee = Math.mulDiv(cashIn, feeBps, BPS, Math.Rounding.Ceil);
        // tokens = usd / price, usd8 = net * 1e8 / cashUnit  ->  tokens = net * 1e8 * 10^dec / (cashUnit * price)
        stockOut = ((cashIn - fee) * 1e8 * 10 ** IDeskToken(stock).decimals()) / (cashUnit * price);
    }

    /// @notice tUSDC received for `stockIn` (after the fee), the fee, and the price used. Reverts on a stale price.
    function quoteSell(address stock, uint256 stockIn) public view returns (uint256 cashOut, uint256 fee, uint256 price) {
        price = _price(stock);
        uint256 gross = (stockIn * price * cashUnit) / (1e8 * 10 ** IDeskToken(stock).decimals());
        fee = Math.mulDiv(gross, feeBps, BPS, Math.Rounding.Ceil);
        cashOut = gross - fee;
    }

    function _price(address stock) internal view returns (uint256) {
        if (stock == cashToken || !exchange.isListed(stock)) revert NotListed(stock);
        if (block.timestamp - exchange.priceUpdatedAt(stock) > maxPriceAge) revert StalePrice(stock);
        return exchange.checkedPrice(stock);
    }
}
