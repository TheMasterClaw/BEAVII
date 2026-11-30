// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {OptionMath} from "./OptionMath.sol";

/// @notice The shared StockExchange price feed (USD, 8 decimals per whole token).
interface IStockPriceFeed {
    function price(address token) external view returns (uint256);
    function priceUpdatedAt(address token) external view returns (uint256);
}

interface IERC20Decimals {
    function decimals() external view returns (uint8);
}

/// @title StockOptions
/// @notice Fractional, cash-settled European calls and puts on the tokenized stocks, written by a USDC liquidity pool.
///
///   - Fractional: size is 18-decimal, 1e18 = an option on one whole stock token. There is no 100-share lot; a
///     0.01 TSLA call is a valid trade. Positions are ERC-1155 tokens (id = series id), so they can be transferred.
///   - Counterparty: a single pool of the cash token (tUSDC). LPs deposit cash and earn premiums; the pool sells
///     options at Black-Scholes value plus a spread and buys them back before expiry at value minus the spread.
///   - Fully collateralised: every option locks `strike` of cash per unit. Puts pay max(K-S, 0) <= K. Calls pay
///     min(max(S-K, 0), K), i.e. the payout is capped at a 100% rally above the strike (a K/2K call spread), and are
///     priced as that spread. The pool therefore can always pay every holder.
///   - Settlement: European, cash, at the first exchange price pushed at or after expiry (Friday 21:00 UTC). Anyone
///     can settle. Holders then exercise to collect, or the payout waits for them.
///   - Pricing inputs: spot from the StockExchange feed, implied vol per underlying set by the agent, fixed rate.
///   - Revenue: LPs earn the spread; the platform treasury earns a fee on every trade and exercise (see _tradeFee),
///     with a per-trade floor so even the smallest fractional trade pays for the gas the platform spends on it.
///   - P&L: each holder's all-in cost basis is tracked per series (and follows transfers), and closing a position by
///     selling or exercising books realised profit or loss onchain. LP deposits are tracked the same way.
///
/// TESTNET DESIGN. The feed updates about once a day, so quotes are on a stale spot and can be arbitraged by anyone
/// who knows the live price; trading closes `tradingCutoff` before expiry to stop the worst of it (buying with the
/// settlement price already known). A mainnet version needs a low-latency oracle.
contract StockOptions is ERC1155, Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Series {
        address underlying;
        uint64 expiry;
        bool isCall;
        bool settled;
        uint128 strike; // USD, 8 decimals
        uint128 settlementPrice; // USD, 8 decimals (0 until settled)
        uint256 payoutPerUnit; // USD wad per 1e18 size (0 until settled)
        uint256 openInterest; // 18-decimal size outstanding
    }

    struct SeriesView {
        uint256 id;
        Series series;
    }

    struct Quote {
        uint256 spot; // USD, 8 decimals
        uint256 fairPerUnit; // USD wad, Black-Scholes value of the capped option
        uint256 askPerUnit; // USD wad, what a buyer pays
        uint256 bidPerUnit; // USD wad, what a seller receives
        uint256 collateralPerUnit; // USD wad, cash locked by the pool
        uint256 timeToExpiry; // seconds
    }

    struct PoolState {
        uint256 cash; // USD wad held by this contract
        uint256 locked; // USD wad backing open series
        uint256 owed; // USD wad of settled payouts not yet exercised
        uint256 liability; // USD wad: owed + marked value of every open series
        uint256 poolValue; // USD wad belonging to LPs
        uint256 free; // USD wad LPs can withdraw / the pool can still write against
        uint256 totalShares;
        uint256 activeSeries;
    }

    uint256 internal constant BPS = 10_000;
    uint256 internal constant WEEK = 7 days;
    uint256 internal constant EXPIRY_OFFSET = 1 days + 21 hours; // Friday 21:00 UTC (the epoch was a Thursday)
    uint256 internal constant VIRTUAL = 1e18; // LP share offset against first-deposit inflation
    uint256 public constant MIN_SIZE = 1e15; // 0.001 of a share
    uint256 public constant MAX_VOL = 5e18; // 500%
    uint256 public constant SETTLE_GRACE = 7 days;
    uint256 public constant MAX_ACTIVE_CAP = 128;

    IERC20 public immutable cashToken;
    uint256 internal immutable cashScale; // 10 ** (18 - cash decimals)
    IStockPriceFeed public immutable feed;

    mapping(address => bool) public authorizedAgents;
    /// @notice Implied vol per underlying (wad). Zero means the stock is not optionable.
    mapping(address => uint256) public volatility;

    uint256 public spreadBps = 300; // 3% around fair value
    uint256 public minPremiumBps = 5; // ask is at least 0.05% of strike per unit
    uint256 public maxUtilizationBps = 8_000; // collateral may use at most 80% of the pool
    uint256 public riskFreeRate = 0.04e18;
    uint256 public maxPriceAge = 4 days; // covers a weekend between daily feed updates
    uint256 public tradingCutoff = 1 days;
    uint256 public maxExpiry = 35 days;
    uint256 public moneynessBandBps = 5_000; // new series strike within +/-50% of spot
    uint256 public maxActiveSeries = 64;

    mapping(uint256 => Series) internal seriesInfo;
    uint256[] internal allSeries;
    uint256[] internal activeSeries; // unsettled series, marked to market in pool value
    mapping(uint256 => uint256) internal activeIndex; // id -> index + 1

    uint256 public lockedCollateral; // wad
    uint256 public owedPayouts; // wad
    mapping(address => uint256) public lpShares;
    uint256 public totalLpShares;

    // ---- platform fees (paid to the treasury in cash, on top of the LPs' spread). Deribit-style schedule:
    //      trade fee = max(minTradeFee, min(notional * takerFeeBps, premium * feeCapBps))
    //      exercise fee = min(notional * exerciseFeeBps, payout * feeCapBps), only on a positive payout
    address public treasury;
    uint256 public takerFeeBps = 3; // 0.03% of the underlying notional per trade
    uint256 public exerciseFeeBps = 2; // 0.02% of the notional on exercise
    uint256 public feeCapBps = 1_250; // never more than 12.5% of the option's value
    uint256 public minTradeFee = 0.02e18; // USD wad floor per trade: covers settlement + price-sync gas
    uint256 public protocolFeesUsd; // wad, cumulative

    // ---- profit and loss, all USD wad. Cost basis is all-in (premium + fee) and follows ERC-1155 transfers.
    mapping(address => mapping(uint256 => uint256)) public costBasis;
    mapping(address => int256) public realizedPnl;
    mapping(address => uint256) public lpCostBasis;
    mapping(address => int256) public lpRealizedPnl;
    mapping(address => uint256) public totalTrades;

    event AgentUpdated(address indexed agent, bool authorized);
    event VolatilityUpdated(address indexed underlying, uint256 vol);
    event ParamsUpdated();
    event SeriesCreated(uint256 indexed id, address indexed underlying, uint256 strike, uint256 expiry, bool isCall);
    event Bought(address indexed buyer, uint256 indexed id, uint256 size, uint256 premium, uint256 fee, uint256 spot);
    event Sold(address indexed seller, uint256 indexed id, uint256 size, uint256 proceeds, uint256 fee, uint256 spot);
    event Settled(uint256 indexed id, uint256 settlementPrice, uint256 payoutPerUnit, uint256 openInterest);
    event Exercised(address indexed holder, uint256 indexed id, uint256 size, uint256 payout, uint256 fee);
    event Realized(address indexed account, uint256 indexed id, int256 pnl);
    event FeesUpdated(uint256 takerFeeBps, uint256 exerciseFeeBps, uint256 feeCapBps, uint256 minTradeFee);
    event TreasuryUpdated(address indexed treasury);
    event LiquidityAdded(address indexed lp, uint256 amount, uint256 shares);
    event LiquidityRemoved(address indexed lp, uint256 shares, uint256 amount);

    error NotAgent();
    error NotOptionable(address underlying);
    error BadExpiry(uint256 expiry);
    error BadStrike(uint256 strike);
    error BadParam();
    error TradingClosed(uint256 id);
    error StalePrice(address underlying);
    error SizeTooSmall();
    error Slippage(uint256 amount, uint256 limit);
    error InsufficientLiquidity(uint256 needed, uint256 available);
    error TooManySeries();
    error UnknownSeries(uint256 id);
    error NotExpired(uint256 id);
    error NotSettled(uint256 id);
    error NoSettlementPrice(uint256 id);
    error ZeroAmount();

    modifier onlyAgent() {
        if (msg.sender != owner() && !authorizedAgents[msg.sender]) revert NotAgent();
        _;
    }

    constructor(address cashToken_, address feed_, address treasury_, address agent_, address owner_)
        ERC1155("")
        Ownable(owner_)
    {
        cashToken = IERC20(cashToken_);
        treasury = treasury_;
        cashScale = 10 ** (18 - IERC20Decimals(cashToken_).decimals());
        feed = IStockPriceFeed(feed_);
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

    /// @notice Set implied vols. Zero delists an underlying for new trades (open series still settle).
    function setVolatilities(address[] calldata underlyings, uint256[] calldata vols) external onlyAgent {
        if (underlyings.length != vols.length) revert BadParam();
        for (uint256 i; i < underlyings.length; ++i) {
            if (vols[i] > MAX_VOL) revert BadParam();
            volatility[underlyings[i]] = vols[i];
            emit VolatilityUpdated(underlyings[i], vols[i]);
        }
    }

    function setParams(
        uint256 spreadBps_,
        uint256 minPremiumBps_,
        uint256 maxUtilizationBps_,
        uint256 riskFreeRate_,
        uint256 maxPriceAge_,
        uint256 tradingCutoff_,
        uint256 maxExpiry_,
        uint256 moneynessBandBps_,
        uint256 maxActiveSeries_
    ) external onlyOwner {
        if (
            spreadBps_ > 2_000 || minPremiumBps_ > 1_000 || maxUtilizationBps_ > BPS || riskFreeRate_ > 0.2e18
                || maxPriceAge_ == 0 || tradingCutoff_ > 7 days || maxExpiry_ > 366 days || moneynessBandBps_ >= BPS
                || maxActiveSeries_ == 0 || maxActiveSeries_ > MAX_ACTIVE_CAP
        ) revert BadParam();
        spreadBps = spreadBps_;
        minPremiumBps = minPremiumBps_;
        maxUtilizationBps = maxUtilizationBps_;
        riskFreeRate = riskFreeRate_;
        maxPriceAge = maxPriceAge_;
        tradingCutoff = tradingCutoff_;
        maxExpiry = maxExpiry_;
        moneynessBandBps = moneynessBandBps_;
        maxActiveSeries = maxActiveSeries_;
        emit ParamsUpdated();
    }

    function setTreasury(address treasury_) external onlyOwner {
        treasury = treasury_;
        emit TreasuryUpdated(treasury_);
    }

    function setFees(uint256 takerFeeBps_, uint256 exerciseFeeBps_, uint256 feeCapBps_, uint256 minTradeFee_)
        external
        onlyOwner
    {
        if (takerFeeBps_ > 50 || exerciseFeeBps_ > 50 || feeCapBps_ > 5_000 || minTradeFee_ > 1e18) revert BadParam();
        takerFeeBps = takerFeeBps_;
        exerciseFeeBps = exerciseFeeBps_;
        feeCapBps = feeCapBps_;
        minTradeFee = minTradeFee_;
        emit FeesUpdated(takerFeeBps_, exerciseFeeBps_, feeCapBps_, minTradeFee_);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ------------------------------------------------------------------ liquidity

    /// @notice Deposit cash into the writing pool. Shares are priced at pool value (cash minus marked liabilities).
    function addLiquidity(uint256 amount, uint256 minShares) external nonReentrant whenNotPaused returns (uint256 shares) {
        if (amount == 0) revert ZeroAmount();
        uint256 value = poolValue();
        uint256 wad = amount * cashScale;
        shares = (wad * (totalLpShares + VIRTUAL)) / (value + VIRTUAL);
        if (shares == 0) revert ZeroAmount();
        if (shares < minShares) revert Slippage(shares, minShares);
        cashToken.safeTransferFrom(msg.sender, address(this), amount);
        lpShares[msg.sender] += shares;
        totalLpShares += shares;
        lpCostBasis[msg.sender] += wad;
        emit LiquidityAdded(msg.sender, amount, shares);
    }

    /// @notice Redeem LP shares for cash at pool value. Only unlocked cash can leave the pool.
    function removeLiquidity(uint256 shares, uint256 minAmount) external nonReentrant returns (uint256 amount) {
        if (shares == 0) revert ZeroAmount();
        uint256 value = poolValue();
        uint256 wad = (shares * (value + VIRTUAL)) / (totalLpShares + VIRTUAL);
        if (wad > value) wad = value;
        uint256 free = _free();
        if (wad > free) revert InsufficientLiquidity(wad, free);
        amount = wad / cashScale;
        if (amount < minAmount) revert Slippage(amount, minAmount);
        uint256 basisOut = (lpCostBasis[msg.sender] * shares) / lpShares[msg.sender];
        lpCostBasis[msg.sender] -= basisOut;
        lpRealizedPnl[msg.sender] += int256(amount * cashScale) - int256(basisOut);
        lpShares[msg.sender] -= shares;
        totalLpShares -= shares;
        cashToken.safeTransfer(msg.sender, amount);
        emit LiquidityRemoved(msg.sender, shares, amount);
    }

    // ------------------------------------------------------------------ trading

    /// @notice Buy `size` (1e18 = one share) of an option from the pool. Creates the series on first trade.
    /// @param maxCost most cash (cash-token units) the buyer will pay, premium plus platform fee
    function buy(address underlying, uint256 strike, uint256 expiry, bool isCall, uint256 size, uint256 maxCost)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 id, uint256 premium, uint256 fee)
    {
        if (size < MIN_SIZE) revert SizeTooSmall();
        id = seriesId(underlying, strike, expiry, isCall);
        Series storage s = seriesInfo[id];
        uint256 spot = _spot(underlying);
        if (s.underlying == address(0)) _createSeries(id, underlying, strike, expiry, isCall, spot);
        _checkOpen(id, s.expiry);

        Quote memory q = _quote(s.underlying, s.strike, s.expiry, s.isCall, spot);
        (premium, fee) = _buyCost(q, size);
        if (premium == 0) revert SizeTooSmall();
        if (premium + fee > maxCost) revert Slippage(premium + fee, maxCost);

        uint256 collateral = _ceilDiv(q.collateralPerUnit * size, 1e18);
        cashToken.safeTransferFrom(msg.sender, address(this), premium);
        _collectFee(msg.sender, fee);
        costBasis[msg.sender][id] += (premium + fee) * cashScale;
        ++totalTrades[msg.sender];
        uint256 capacity = ((_cash() - owedPayouts) * maxUtilizationBps) / BPS;
        if (lockedCollateral + collateral > capacity) {
            revert InsufficientLiquidity(collateral, capacity > lockedCollateral ? capacity - lockedCollateral : 0);
        }
        lockedCollateral += collateral;
        s.openInterest += size;
        emit Bought(msg.sender, id, size, premium, fee, spot);
        _mint(msg.sender, id, size, "");
    }

    /// @notice Sell `size` of a held option back to the pool before the trading cutoff.
    /// @param minProceeds fewest cash-token units the seller accepts, after the platform fee
    function sell(uint256 id, uint256 size, uint256 minProceeds)
        external
        nonReentrant
        returns (uint256 proceeds, uint256 fee)
    {
        if (size == 0) revert ZeroAmount();
        Series storage s = _series(id);
        _checkOpen(id, s.expiry);
        uint256 spot = _spot(s.underlying);
        Quote memory q = _quote(s.underlying, s.strike, s.expiry, s.isCall, spot);
        (proceeds, fee) = _sellProceeds(q, size);
        if (proceeds < minProceeds) revert Slippage(proceeds, minProceeds);

        _realize(msg.sender, id, size, proceeds);
        _burn(msg.sender, id, size);
        _unlock(q.collateralPerUnit, size);
        s.openInterest -= size;
        ++totalTrades[msg.sender];
        _payFee(fee);
        if (proceeds > 0) cashToken.safeTransfer(msg.sender, proceeds);
        emit Sold(msg.sender, id, size, proceeds, fee, spot);
    }

    /// @notice Fix a series' payout from the first price pushed at or after expiry (or, after SETTLE_GRACE with no
    ///         new price, the last known price so collateral is never stuck). Callable by anyone.
    function settle(uint256 id) public {
        Series storage s = _series(id);
        if (s.settled) return;
        if (block.timestamp < s.expiry) revert NotExpired(id);
        uint256 px = feed.price(s.underlying);
        if (px == 0 || (feed.priceUpdatedAt(s.underlying) < s.expiry && block.timestamp < s.expiry + SETTLE_GRACE)) {
            revert NoSettlementPrice(id);
        }
        uint256 strikeWad = uint256(s.strike) * 1e10;
        uint256 perUnit = OptionMath.payout(s.isCall, px * 1e10, strikeWad);
        _unlock(strikeWad, s.openInterest);
        owedPayouts += (s.openInterest * perUnit) / 1e18;
        s.settled = true;
        s.settlementPrice = uint128(px);
        s.payoutPerUnit = perUnit;
        _removeActive(id);
        emit Settled(id, px, perUnit, s.openInterest);
    }

    /// @notice Settle every expired series that has a settlement price. For the agent's cron.
    function settleExpired() external returns (uint256 settledCount) {
        for (uint256 i = activeSeries.length; i > 0; --i) {
            uint256 id = activeSeries[i - 1];
            Series storage s = seriesInfo[id];
            if (block.timestamp < s.expiry) continue;
            if (feed.price(s.underlying) == 0) continue;
            if (feed.priceUpdatedAt(s.underlying) < s.expiry && block.timestamp < s.expiry + SETTLE_GRACE) continue;
            settle(id);
            ++settledCount;
        }
    }

    /// @notice Burn `size` of an expired option and collect its payout (settles the series first if needed).
    function exercise(uint256 id, uint256 size) external nonReentrant returns (uint256 payout, uint256 fee) {
        if (size == 0) revert ZeroAmount();
        Series storage s = _series(id);
        if (!s.settled) settle(id);
        uint256 wad = (size * s.payoutPerUnit) / 1e18;
        (payout, fee) = _exerciseSplit(wad, (size * uint256(s.settlementPrice) * 1e10) / 1e18);
        _realize(msg.sender, id, size, payout);
        _burn(msg.sender, id, size);
        owedPayouts = wad > owedPayouts ? 0 : owedPayouts - wad;
        s.openInterest -= size;
        _payFee(fee);
        if (payout > 0) cashToken.safeTransfer(msg.sender, payout);
        emit Exercised(msg.sender, id, size, payout, fee);
    }

    // ------------------------------------------------------------------ views

    function seriesId(address underlying, uint256 strike, uint256 expiry, bool isCall) public pure returns (uint256) {
        return uint256(keccak256(abi.encode(underlying, strike, expiry, isCall)));
    }

    function getSeries(uint256 id) external view returns (Series memory) {
        return seriesInfo[id];
    }

    function seriesCount() external view returns (uint256) {
        return allSeries.length;
    }

    /// @notice Series in creation order, for indexers and the positions view.
    function getSeriesRange(uint256 offset, uint256 limit) external view returns (SeriesView[] memory out) {
        uint256 end = offset + limit > allSeries.length ? allSeries.length : offset + limit;
        if (offset >= end) return out;
        out = new SeriesView[](end - offset);
        for (uint256 i = offset; i < end; ++i) out[i - offset] = SeriesView(allSeries[i], seriesInfo[allSeries[i]]);
    }

    function getActiveSeries() external view returns (SeriesView[] memory out) {
        out = new SeriesView[](activeSeries.length);
        for (uint256 i; i < activeSeries.length; ++i) out[i] = SeriesView(activeSeries[i], seriesInfo[activeSeries[i]]);
    }

    /// @notice Price an option, existing series or not. Reverts if the spot is stale or the stock is not optionable.
    function quote(address underlying, uint256 strike, uint256 expiry, bool isCall) external view returns (Quote memory) {
        return _quote(underlying, strike, expiry, isCall, _spot(underlying));
    }

    /// @notice Exact cost of a buy right now, in cash-token units: premium to the pool, fee to the platform.
    function previewBuy(address underlying, uint256 strike, uint256 expiry, bool isCall, uint256 size)
        external
        view
        returns (uint256 premium, uint256 fee)
    {
        return _buyCost(_quote(underlying, strike, expiry, isCall, _spot(underlying)), size);
    }

    /// @notice Exact proceeds of selling `size` of series `id` back right now, in cash-token units, after the fee.
    function previewSell(uint256 id, uint256 size) external view returns (uint256 proceeds, uint256 fee) {
        Series storage s = _series(id);
        return _sellProceeds(_quote(s.underlying, s.strike, s.expiry, s.isCall, _spot(s.underlying)), size);
    }

    /// @notice Exact cash paid out for exercising `size` of a settled series, after the fee.
    function previewExercise(uint256 id, uint256 size) external view returns (uint256 payout, uint256 fee) {
        Series storage s = _series(id);
        if (!s.settled) revert NotSettled(id);
        return _exerciseSplit((size * s.payoutPerUnit) / 1e18, (size * uint256(s.settlementPrice) * 1e10) / 1e18);
    }

    /// @notice Is `expiry` a listed expiry (a Friday 21:00 UTC)?
    function isExpiry(uint256 expiry) public pure returns (bool) {
        return expiry % WEEK == EXPIRY_OFFSET;
    }

    /// @notice Listed strike increment for a strike level (8 decimals), like an exchange's strike grid.
    function strikeStep(uint256 strike) public pure returns (uint256) {
        if (strike < 10e8) return 0.25e8;
        if (strike < 50e8) return 0.5e8;
        if (strike < 100e8) return 1e8;
        if (strike < 250e8) return 2.5e8;
        if (strike < 500e8) return 5e8;
        if (strike < 1000e8) return 10e8;
        return 25e8;
    }

    function poolState() external view returns (PoolState memory p) {
        p.cash = _cash();
        p.locked = lockedCollateral;
        p.owed = owedPayouts;
        p.liability = _liability();
        p.poolValue = p.cash > p.liability ? p.cash - p.liability : 0;
        p.free = _free();
        p.totalShares = totalLpShares;
        p.activeSeries = activeSeries.length;
    }

    /// @notice LP value (USD wad): cash minus owed payouts minus every open series marked at fair value.
    function poolValue() public view returns (uint256) {
        uint256 cash = _cash();
        uint256 liability = _liability();
        return cash > liability ? cash - liability : 0;
    }

    function lpValue(address lp) external view returns (uint256) {
        if (totalLpShares == 0) return 0;
        return (lpShares[lp] * poolValue()) / totalLpShares;
    }

    // ------------------------------------------------------------------ internal

    function _createSeries(uint256 id, address underlying, uint256 strike, uint256 expiry, bool isCall, uint256 spot)
        internal
    {
        if (volatility[underlying] == 0) revert NotOptionable(underlying);
        if (!isExpiry(expiry) || expiry > block.timestamp + maxExpiry || expiry < block.timestamp + tradingCutoff) {
            revert BadExpiry(expiry);
        }
        if (strike == 0 || strike > type(uint128).max || strike % strikeStep(strike) != 0) revert BadStrike(strike);
        if (strike * BPS < spot * (BPS - moneynessBandBps) || strike * BPS > spot * (BPS + moneynessBandBps)) {
            revert BadStrike(strike);
        }
        if (activeSeries.length >= maxActiveSeries) revert TooManySeries();
        seriesInfo[id] = Series(underlying, uint64(expiry), isCall, false, uint128(strike), 0, 0, 0);
        allSeries.push(id);
        activeSeries.push(id);
        activeIndex[id] = activeSeries.length;
        emit SeriesCreated(id, underlying, strike, expiry, isCall);
    }

    function _quote(address underlying, uint256 strike, uint256 expiry, bool isCall, uint256 spot)
        internal
        view
        returns (Quote memory q)
    {
        uint256 vol = volatility[underlying];
        if (vol == 0) revert NotOptionable(underlying);
        if (strike == 0) revert BadStrike(strike);
        q.spot = spot;
        q.timeToExpiry = expiry > block.timestamp ? expiry - block.timestamp : 0;
        uint256 strikeWad = strike * 1e10;
        q.collateralPerUnit = strikeWad;
        q.fairPerUnit = OptionMath.cappedValue(
            isCall, spot * 1e10, strikeWad, vol, (q.timeToExpiry * 1e18) / OptionMath.YEAR, riskFreeRate
        );
        q.askPerUnit = (q.fairPerUnit * (BPS + spreadBps)) / BPS;
        uint256 floor = (strikeWad * minPremiumBps) / BPS;
        if (q.askPerUnit < floor) q.askPerUnit = floor;
        if (q.askPerUnit > strikeWad) q.askPerUnit = strikeWad;
        q.bidPerUnit = (q.fairPerUnit * (BPS - spreadBps)) / BPS;
    }

    /// @dev owed payouts + each open series at fair value (intrinsic once expired), never more than its collateral.
    function _liability() internal view returns (uint256 total) {
        total = owedPayouts;
        for (uint256 i; i < activeSeries.length; ++i) {
            Series storage s = seriesInfo[activeSeries[i]];
            if (s.openInterest == 0) continue;
            uint256 px = feed.price(s.underlying);
            uint256 strikeWad = uint256(s.strike) * 1e10;
            uint256 perUnit;
            if (px == 0) {
                perUnit = strikeWad; // unpriced: assume the worst
            } else if (block.timestamp >= s.expiry) {
                perUnit = OptionMath.payout(s.isCall, px * 1e10, strikeWad);
            } else {
                uint256 vol = volatility[s.underlying];
                if (vol == 0) vol = 1e18; // delisted mid-life: mark at a high vol rather than at intrinsic
                uint256 t = ((uint256(s.expiry) - block.timestamp) * 1e18) / OptionMath.YEAR;
                perUnit = OptionMath.cappedValue(s.isCall, px * 1e10, strikeWad, vol, t, riskFreeRate);
            }
            total += _ceilDiv(perUnit * s.openInterest, 1e18);
        }
    }

    function _free() internal view returns (uint256) {
        uint256 reserved = owedPayouts + lockedCollateral;
        uint256 cash = _cash();
        return cash > reserved ? cash - reserved : 0;
    }

    function _cash() internal view returns (uint256) {
        return cashToken.balanceOf(address(this)) * cashScale;
    }

    function _spot(address underlying) internal view returns (uint256 px) {
        px = feed.price(underlying);
        if (px == 0 || block.timestamp - feed.priceUpdatedAt(underlying) > maxPriceAge) revert StalePrice(underlying);
    }

    function _series(uint256 id) internal view returns (Series storage s) {
        s = seriesInfo[id];
        if (s.underlying == address(0)) revert UnknownSeries(id);
    }

    function _checkOpen(uint256 id, uint256 expiry) internal view {
        if (block.timestamp + tradingCutoff >= expiry) revert TradingClosed(id);
    }

    function _unlock(uint256 perUnit, uint256 size) internal {
        uint256 amt = _ceilDiv(perUnit * size, 1e18);
        lockedCollateral = amt > lockedCollateral ? 0 : lockedCollateral - amt;
    }

    function _removeActive(uint256 id) internal {
        uint256 idx = activeIndex[id];
        if (idx == 0) return;
        uint256 last = activeSeries[activeSeries.length - 1];
        activeSeries[idx - 1] = last;
        activeIndex[last] = idx;
        activeSeries.pop();
        delete activeIndex[id];
    }

    /// @dev Platform fee in USD wad for a trade of `notional` (spot * size) on an option worth `value`.
    function _tradeFee(uint256 notional, uint256 value) internal view returns (uint256 fee) {
        fee = (notional * takerFeeBps) / BPS;
        uint256 cap = (value * feeCapBps) / BPS;
        if (fee > cap) fee = cap;
        if (fee < minTradeFee) fee = minTradeFee;
    }

    function _buyCost(Quote memory q, uint256 size) internal view returns (uint256 premium, uint256 fee) {
        uint256 premiumWad = _ceilDiv(q.askPerUnit * size, 1e18);
        premium = _ceilDiv(premiumWad, cashScale);
        fee = treasury == address(0) ? 0 : _ceilDiv(_tradeFee((q.spot * 1e10 * size) / 1e18, premiumWad), cashScale);
    }

    function _sellProceeds(Quote memory q, uint256 size) internal view returns (uint256 proceeds, uint256 fee) {
        uint256 gross = (q.bidPerUnit * size) / 1e18 / cashScale;
        fee = treasury == address(0) ? 0 : _ceilDiv(_tradeFee((q.spot * 1e10 * size) / 1e18, gross * cashScale), cashScale);
        if (fee > gross) fee = gross; // a sale never costs the seller money
        proceeds = gross - fee;
    }

    function _exerciseSplit(uint256 payoutWad, uint256 notional) internal view returns (uint256 payout, uint256 fee) {
        uint256 gross = payoutWad / cashScale;
        if (gross == 0 || treasury == address(0)) return (gross, 0);
        uint256 feeWad = (notional * exerciseFeeBps) / BPS;
        uint256 cap = (payoutWad * feeCapBps) / BPS;
        fee = (feeWad > cap ? cap : feeWad) / cashScale;
        payout = gross - fee;
    }

    /// @dev Buyer pays the fee straight to the treasury.
    function _collectFee(address from, uint256 fee) internal {
        if (fee == 0) return;
        cashToken.safeTransferFrom(from, treasury, fee);
        protocolFeesUsd += fee * cashScale;
    }

    /// @dev Fee withheld from cash this contract is paying out.
    function _payFee(uint256 fee) internal {
        if (fee == 0) return;
        cashToken.safeTransfer(treasury, fee);
        protocolFeesUsd += fee * cashScale;
    }

    /// @dev Close `size` of `account`'s position for `received` cash units: realise P&L against its cost basis.
    function _realize(address account, uint256 id, uint256 size, uint256 received) internal {
        uint256 bal = balanceOf(account, id);
        uint256 basisOut = bal == 0 ? 0 : (costBasis[account][id] * size) / bal;
        costBasis[account][id] -= basisOut;
        int256 pnl = int256(received * cashScale) - int256(basisOut);
        realizedPnl[account] += pnl;
        emit Realized(account, id, pnl);
    }

    /// @dev Cost basis moves with transferred options, pro rata, so P&L stays with whoever holds the position.
    function _update(address from, address to, uint256[] memory ids, uint256[] memory values) internal override {
        if (from != address(0) && to != address(0)) {
            for (uint256 i; i < ids.length; ++i) {
                uint256 bal = balanceOf(from, ids[i]);
                if (bal == 0) continue;
                uint256 moved = (costBasis[from][ids[i]] * values[i]) / bal;
                costBasis[from][ids[i]] -= moved;
                costBasis[to][ids[i]] += moved;
            }
        }
        super._update(from, to, ids, values);
    }

    function _ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }
}
