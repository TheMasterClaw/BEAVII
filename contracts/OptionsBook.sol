// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IBookPriceFeed {
    function price(address token) external view returns (uint256);
    function priceUpdatedAt(address token) external view returns (uint256);
}

interface IDecimals {
    function decimals() external view returns (uint8);
}

/// @title OptionsBook
/// @notice Peer-to-peer options on tokenized stocks, in any size down to 0.001 of a share. Users write options and trade
///         them on an onchain limit order book; nobody quotes prices but the users themselves.
///
///   - Covered calls: the writer locks one share of the stock per call. Calls are NOT capped: at expiry the holder gets
///     max(S-K, 0) paid in the stock itself ((S-K)/S shares per call, "net share settlement") and the writer gets the
///     rest of the share back. No new mint/burn rights are needed anywhere.
///   - Cash-secured puts: the writer locks the strike in cash. The holder gets max(K-S, 0) in cash, the writer the rest.
///   - Writing = minting a long+short pair: the long is an ERC-1155 token (id = series id) the writer can sell; the
///     short is recorded against the writer with its collateral. Holding both lets you close the pair at any time.
///   - Order book: post bids (cash escrowed) or asks (option tokens escrowed, optionally written on the spot) at your
///     own price; anyone fills them in part or whole. Getting longs in a series you are short closes the pair
///     automatically, so "buy to close" is just buying.
///   - Fees (tastytrade-style): only a taker who OPENS a position pays, per share, with a floor and a cap per fill.
///     Closing trades, posting orders (makers) and exercise are free.
///   - Spreads: a short can be written against longs of another strike (same stock, expiry, type) plus only the strike
///     gap, so verticals and iron condors lock their max loss, not full collateral. `fillMany` trades up to 8 legs
///     atomically (spreads, condors, rolls) under one net-cash limit.
///   - Settlement: European, at the first StockExchange price pushed at or after expiry (Friday 21:00 UTC), or the
///     last price after SETTLE_GRACE. Anyone can settle; holders exercise, writers redeem.
contract OptionsBook is ERC1155, Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Series {
        address underlying;
        uint64 expiry;
        bool isCall;
        bool settled;
        uint128 strike; // USD, 8 decimals
        uint128 settlementPrice; // USD, 8 decimals
        uint256 openInterest; // 18-decimal size of written, unexpired options (= long supply incl. escrow)
    }

    /// @notice A short written against a long in another strike of the same stock, expiry and type (a spread).
    ///         The long is locked instead of full collateral; `extra` covers the strike gap.
    struct Hedge {
        uint256 hedgeId;
        uint256 size;
        uint256 extra; // collateral units locked on top (cash for puts, stock for calls)
    }

    /// @notice One leg of an atomic multi-leg trade.
    struct ComboLeg {
        uint256 orderId;
        uint256 size;
        bool writeFirst; // selling into a bid: write the options first
        uint256 hedgeId; // with writeFirst: write as a spread against longs of this series you hold (0 = fully collateralised)
    }

    struct Order {
        address maker;
        bool isBuy;
        uint256 id; // series
        uint256 price; // cash-token units per 1e18 size (one share)
        uint256 remaining; // 18-decimal size
    }

    uint256 internal constant WEEK = 7 days;
    uint256 internal constant EXPIRY_OFFSET = 1 days + 21 hours; // Fridays 21:00 UTC
    uint256 public constant MIN_SIZE = 1e15; // 0.001 share
    uint256 public constant SETTLE_GRACE = 7 days;

    IERC20 public immutable cashToken;
    uint8 internal immutable cashDecimals;
    IBookPriceFeed public immutable feed;

    address public treasury;
    uint256 public openFeePerShare; // cash units per share opened by a taker ($0.01 = 1 per 100-share contract)
    uint256 public minFee; // cash units per opening fill
    uint256 public maxFee; // cash units per fill (tastytrade caps a leg at $10)
    uint256 public maxExpiry = 35 days;
    uint256 public moneynessBandBps = 5_000;
    uint256 public feesCollected; // cash units, cumulative

    mapping(address => uint8) public underlyingDecimals; // 0 = not listed
    mapping(uint256 => Series) internal seriesInfo;
    uint256[] internal allSeries;
    mapping(address => mapping(uint256 => uint256)) public shortSize;
    /// @notice Net cash a trader has paid (-) or received (+) per series: premiums, fees, payouts, redemptions.
    ///         Collateral is not counted. Position P&L = cashFlow + value of what is still held.
    mapping(address => mapping(uint256 => int256)) public cashFlow;

    mapping(uint256 => Order) public orders;
    uint256 public nextOrderId = 1;
    uint256 public nextComboId = 1;

    mapping(address => mapping(uint256 => Hedge)) public hedges; // writer => short series => spread position
    mapping(uint256 => mapping(uint256 => uint256)) public hedgeLocked; // short series => hedge series => longs held
    mapping(uint256 => uint256[]) internal hedgeIdsOf; // short series => hedge series used

    event Listed(address indexed underlying, bool listed);
    event Combo(uint256 indexed comboId, address indexed taker, uint256 legs, int256 netCash);
    event SpreadWritten(address indexed writer, uint256 indexed id, uint256 indexed hedgeId, uint256 size, uint256 extra);
    event SpreadClosed(address indexed writer, uint256 indexed id, uint256 size);
    event SeriesCreated(uint256 indexed id, address indexed underlying, uint256 strike, uint256 expiry, bool isCall);
    event Written(address indexed writer, uint256 indexed id, uint256 size, uint256 collateral);
    event PairClosed(address indexed writer, uint256 indexed id, uint256 size, uint256 collateral);
    event OrderPosted(uint256 indexed orderId, address indexed maker, uint256 indexed id, bool isBuy, uint256 size, uint256 price);
    event OrderFilled(uint256 indexed orderId, address indexed taker, uint256 size, uint256 cash, uint256 fee, bool takerOpened);
    event OrderCancelled(uint256 indexed orderId, uint256 refundedSize);
    event Settled(uint256 indexed id, uint256 settlementPrice);
    event Exercised(address indexed holder, uint256 indexed id, uint256 size, uint256 payout);
    event Redeemed(address indexed writer, uint256 indexed id, uint256 size, uint256 returned);
    event FeesUpdated(uint256 openFeePerShare, uint256 minFee, uint256 maxFee);
    event TreasuryUpdated(address treasury);

    error NotListed(address underlying);
    error BadExpiry(uint256 expiry);
    error BadStrike(uint256 strike);
    error BadParam();
    error UnknownSeries(uint256 id);
    error UnknownOrder(uint256 orderId);
    error NotMaker();
    error SizeTooSmall();
    error Expired(uint256 id);
    error NotExpired(uint256 id);
    error NotSettled(uint256 id);
    error NoSettlementPrice(uint256 id);
    error StalePrice(address underlying);
    error InsufficientShort(uint256 have, uint256 want);
    error Slippage(uint256 amount, uint256 limit);
    error SelfTrade();
    error BadHedge(uint256 hedgeId);

    constructor(address cashToken_, address feed_, address treasury_, address owner_) ERC1155("") Ownable(owner_) {
        cashToken = IERC20(cashToken_);
        cashDecimals = IDecimals(cashToken_).decimals();
        feed = IBookPriceFeed(feed_);
        treasury = treasury_;
        uint256 cent = 10 ** cashDecimals / 100;
        openFeePerShare = cent; // $0.01 per share = $1 per 100-share contract
        minFee = 2 * cent; // $0.02
        maxFee = 1_000 * cent; // $10
    }

    // ------------------------------------------------------------------ admin

    function setListed(address[] calldata underlyings, bool listed) external onlyOwner {
        for (uint256 i; i < underlyings.length; ++i) {
            underlyingDecimals[underlyings[i]] = listed ? IDecimals(underlyings[i]).decimals() : 0;
            emit Listed(underlyings[i], listed);
        }
    }

    function setFees(uint256 openFeePerShare_, uint256 minFee_, uint256 maxFee_) external onlyOwner {
        uint256 dollar = 10 ** cashDecimals;
        if (openFeePerShare_ > dollar / 10 || minFee_ > dollar || maxFee_ > 100 * dollar || minFee_ > maxFee_) revert BadParam();
        openFeePerShare = openFeePerShare_;
        minFee = minFee_;
        maxFee = maxFee_;
        emit FeesUpdated(openFeePerShare_, minFee_, maxFee_);
    }

    function setTreasury(address treasury_) external onlyOwner {
        treasury = treasury_;
        emit TreasuryUpdated(treasury_);
    }

    function setListingRules(uint256 maxExpiry_, uint256 moneynessBandBps_) external onlyOwner {
        if (maxExpiry_ > 366 days || moneynessBandBps_ >= 10_000) revert BadParam();
        maxExpiry = maxExpiry_;
        moneynessBandBps = moneynessBandBps_;
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ------------------------------------------------------------------ writing

    /// @notice Write `size` options: lock collateral, record the short, receive the long tokens.
    function write(address underlying, uint256 strike, uint256 expiry, bool isCall, uint256 size)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 id)
    {
        id = _seriesFor(underlying, strike, expiry, isCall);
        _writePair(msg.sender, msg.sender, id, size);
    }

    /// @notice Burn longs you hold against your short in the same series and get the collateral back (any time).
    function closePair(uint256 id, uint256 size) external nonReentrant {
        _closePair(msg.sender, id, size);
    }

    // ------------------------------------------------------------------ order book

    /// @notice Post a limit order. Bids escrow cash. Asks escrow option tokens; with `writeFirst` the ask writes new
    ///         options on the spot (sell to open) instead of selling ones you hold.
    /// @param price cash-token units per one share of options
    function postOrder(
        address underlying,
        uint256 strike,
        uint256 expiry,
        bool isCall,
        bool isBuy,
        uint256 size,
        uint256 price,
        bool writeFirst
    ) external nonReentrant whenNotPaused returns (uint256 orderId) {
        if (size < MIN_SIZE) revert SizeTooSmall();
        if (price == 0) revert BadParam();
        uint256 id = _seriesFor(underlying, strike, expiry, isCall);
        if (isBuy) {
            cashToken.safeTransferFrom(msg.sender, address(this), _ceilDiv(size * price, 1e18));
        } else if (writeFirst) {
            _writePair(msg.sender, address(this), id, size);
        } else {
            _update(msg.sender, address(this), _one(id), _one(size)); // escrow held longs
        }
        orderId = nextOrderId++;
        orders[orderId] = Order(msg.sender, isBuy, id, price, size);
        emit OrderPosted(orderId, msg.sender, id, isBuy, size, price);
    }

    /// @notice Fill `size` of an order. Filling a bid sells options to the maker (writing them first if `writeFirst`);
    ///         filling an ask buys them. `limit` caps the cash you pay (asks) or floors the cash you receive (bids).
    function fill(uint256 orderId, uint256 size, uint256 limit, bool writeFirst)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 cash, uint256 fee)
    {
        bool isBuy = orders[orderId].isBuy;
        int256 net;
        (net, cash, fee) = _fill(ComboLeg(orderId, size, writeFirst, 0));
        if (isBuy && uint256(net) < limit) revert Slippage(uint256(net), limit);
        if (!isBuy && uint256(-net) > limit) revert Slippage(uint256(-net), limit);
    }

    /// @notice Fill several orders atomically: a spread, straddle, iron condor or roll in one transaction.
    ///         `minNet` is the least net cash you accept (negative = the most net debit you will pay, fees included).
    ///         Legs run in order, so buy a hedge leg before the short leg that is written against it.
    function fillMany(ComboLeg[] calldata legs, int256 minNet) external nonReentrant whenNotPaused returns (int256 net) {
        if (legs.length == 0 || legs.length > 8) revert BadParam();
        for (uint256 i; i < legs.length; ++i) {
            (int256 n,,) = _fill(legs[i]);
            net += n;
        }
        if (net < minNet) revert Slippage(uint256(net < 0 ? -net : net), uint256(minNet < 0 ? -minNet : minNet));
        emit Combo(nextComboId++, msg.sender, legs.length, net);
    }

    /// @notice Write `size` options of one strike as a spread against `size` longs you hold in `hedgeId` (same stock,
    ///         expiry and type). Locks the longs plus only the strike gap, so a vertical spread locks its max loss.
    function writeSpread(address underlying, uint256 strike, uint256 expiry, bool isCall, uint256 size, uint256 hedgeId)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 id)
    {
        id = _seriesFor(underlying, strike, expiry, isCall);
        _writeHedged(msg.sender, msg.sender, id, hedgeId, size);
    }

    /// @notice Close `size` of a spread short with longs you hold in the short series: frees the hedge and extra.
    function closeSpread(uint256 id, uint256 size) external nonReentrant {
        _closeHedged(msg.sender, id, size);
    }

    /// @notice Cancel the rest of your order and get its escrow back (an unfilled written ask closes its pair).
    function cancel(uint256 orderId) external nonReentrant {
        Order memory o = orders[orderId];
        if (o.maker == address(0)) revert UnknownOrder(orderId);
        if (o.maker != msg.sender) revert NotMaker();
        delete orders[orderId];
        if (o.isBuy) {
            cashToken.safeTransfer(msg.sender, (o.remaining * o.price) / 1e18);
        } else {
            _update(address(this), msg.sender, _one(o.id), _one(o.remaining));
            _autoClose(msg.sender, o.id);
        }
        emit OrderCancelled(orderId, o.remaining);
    }

    /// @dev One fill. Returns the taker's net cash (+ received, - paid incl. fee), the gross premium and the fee.
    function _fill(ComboLeg memory leg) internal returns (int256 net, uint256 cash, uint256 fee) {
        Order storage o = orders[leg.orderId];
        if (o.maker == address(0)) revert UnknownOrder(leg.orderId);
        if (o.maker == msg.sender) revert SelfTrade();
        uint256 size = leg.size;
        if (size == 0 || size > o.remaining) revert BadParam();
        uint256 id = o.id;
        address maker = o.maker;
        if (block.timestamp >= seriesInfo[id].expiry) revert Expired(id);
        o.remaining -= size;

        if (o.isBuy) {
            // taker sells: escrowed cash goes to the taker, options to the maker
            cash = (size * o.price) / 1e18;
            if (leg.writeFirst && leg.hedgeId != 0) _writeHedged(msg.sender, maker, id, leg.hedgeId, size);
            else if (leg.writeFirst) _writePair(msg.sender, maker, id, size);
            else _update(msg.sender, maker, _one(id), _one(size));
            fee = leg.writeFirst ? _fee(size, cash) : 0;
            cashToken.safeTransfer(msg.sender, cash - fee);
            _payFee(fee);
            net = int256(cash - fee);
            cashFlow[maker][id] -= int256(cash);
            _autoClose(maker, id);
        } else {
            // taker buys: pays the maker, receives the escrowed options
            cash = _ceilDiv(size * o.price, 1e18);
            bool opening = shortSize[msg.sender][id] == 0 && hedges[msg.sender][id].size == 0;
            fee = opening ? _fee(size, cash) : 0;
            cashToken.safeTransferFrom(msg.sender, maker, cash);
            if (fee > 0) {
                cashToken.safeTransferFrom(msg.sender, treasury, fee);
                feesCollected += fee;
            }
            net = -int256(cash + fee);
            cashFlow[maker][id] += int256(cash);
            _update(address(this), msg.sender, _one(id), _one(size));
            _autoClose(msg.sender, id);
        }
        cashFlow[msg.sender][id] += net;
        emit OrderFilled(leg.orderId, msg.sender, size, cash, fee, leg.writeFirst || fee > 0);
        if (o.remaining == 0) delete orders[leg.orderId];
    }

    function _writeHedged(address writer, address longTo, uint256 id, uint256 hedgeId, uint256 size) internal {
        if (size < MIN_SIZE) revert SizeTooSmall();
        Series storage s = seriesInfo[id];
        Series storage h = seriesInfo[hedgeId];
        if (
            hedgeId == id || h.underlying != s.underlying || h.expiry != s.expiry || h.isCall != s.isCall || h.settled
                || block.timestamp >= s.expiry
        ) revert BadHedge(hedgeId);
        Hedge storage pos = hedges[writer][id];
        if (pos.size > 0 && pos.hedgeId != hedgeId) revert BadHedge(hedgeId);
        uint256 extra = _spreadExtra(s, h, size);
        if (extra > 0) {
            if (s.isCall) IERC20(s.underlying).safeTransferFrom(writer, address(this), extra);
            else cashToken.safeTransferFrom(writer, address(this), extra);
        }
        _update(writer, address(this), _one(hedgeId), _one(size)); // lock the hedge longs
        if (hedgeLocked[id][hedgeId] == 0) hedgeIdsOf[id].push(hedgeId);
        hedgeLocked[id][hedgeId] += size;
        pos.hedgeId = hedgeId;
        pos.size += size;
        pos.extra += extra;
        s.openInterest += size;
        _update(address(0), longTo, _one(id), _one(size));
        emit SpreadWritten(writer, id, hedgeId, size, extra);
    }

    /// @dev Collateral on top of the hedge so it always covers the short: puts need the strike gap in cash when the
    ///      long strike is lower; calls need (K_long - K_short)/K_short shares when the long strike is higher.
    function _spreadExtra(Series storage s, Series storage h, uint256 size) internal view returns (uint256) {
        if (s.isCall) {
            if (h.strike <= s.strike) return 0;
            return _ceilDiv(size * 10 ** underlyingDecimals[s.underlying] * (h.strike - s.strike), 1e18 * uint256(s.strike));
        }
        if (h.strike >= s.strike) return 0;
        return _ceilDiv(size * (s.strike - h.strike) * 10 ** cashDecimals, 1e26);
    }

    function _closeHedged(address writer, uint256 id, uint256 size) internal {
        if (size == 0) return;
        Series storage s = _series(id);
        if (s.settled) revert Expired(id);
        Hedge storage pos = hedges[writer][id];
        if (pos.size < size) revert InsufficientShort(pos.size, size);
        uint256 extraOut = (pos.extra * size) / pos.size;
        _burn(writer, id, size);
        pos.size -= size;
        pos.extra -= extraOut;
        hedgeLocked[id][pos.hedgeId] -= size;
        s.openInterest -= size;
        _update(address(this), writer, _one(pos.hedgeId), _one(size)); // hedge longs back
        _pay(s, writer, extraOut);
        emit SpreadClosed(writer, id, size);
    }

    // ------------------------------------------------------------------ settlement

    function settle(uint256 id) public {
        Series storage s = _series(id);
        if (s.settled) return;
        if (block.timestamp < s.expiry) revert NotExpired(id);
        uint256 px = feed.price(s.underlying);
        if (px == 0 || (feed.priceUpdatedAt(s.underlying) < s.expiry && block.timestamp < s.expiry + SETTLE_GRACE)) {
            revert NoSettlementPrice(id);
        }
        s.settled = true;
        s.settlementPrice = uint128(px);
        emit Settled(id, px);
        // Exercise the spread hedges this contract holds; their payout stays here to pay this series' holders.
        uint256[] storage hs = hedgeIdsOf[id];
        for (uint256 i; i < hs.length; ++i) {
            uint256 locked = hedgeLocked[id][hs[i]];
            if (locked == 0) continue;
            settle(hs[i]);
            hedgeLocked[id][hs[i]] = 0;
            _burn(address(this), hs[i], locked);
            seriesInfo[hs[i]].openInterest -= locked;
        }
    }

    /// @notice Burn expired longs for the payout: calls pay stock tokens, puts pay cash.
    function exercise(uint256 id, uint256 size) external nonReentrant returns (uint256 payout) {
        Series storage s = _series(id);
        if (!s.settled) settle(id);
        _burn(msg.sender, id, size);
        s.openInterest -= size;
        (payout,) = _split(s, size);
        _pay(s, msg.sender, payout);
        if (!s.isCall) cashFlow[msg.sender][id] += int256(payout);
        emit Exercised(msg.sender, id, size, payout);
    }

    /// @notice After settlement, return a writer's collateral less what the holders are owed.
    function redeem(uint256 id) external nonReentrant returns (uint256 returned) {
        Series storage s = _series(id);
        if (!s.settled) settle(id);
        uint256 size = shortSize[msg.sender][id];
        Hedge memory pos = hedges[msg.sender][id];
        if (size == 0 && pos.size == 0) revert InsufficientShort(0, 1);
        shortSize[msg.sender][id] = 0;
        if (size > 0) (, returned) = _split(s, size);
        if (pos.size > 0) {
            delete hedges[msg.sender][id];
            // hedge payout + extra - what this short owes (rounded against the writer), never below zero
            (uint256 hedgeIn,) = _split(seriesInfo[pos.hedgeId], pos.size);
            (uint256 owed,) = _split(s, pos.size);
            uint256 assets = hedgeIn + pos.extra;
            uint256 back = assets > owed + 1 ? assets - owed - 1 : 0;
            returned += back;
            if (!s.isCall) cashFlow[msg.sender][id] += int256(back) - int256(pos.extra);
        }
        _pay(s, msg.sender, returned);
        if (!s.isCall && size > 0) {
            // a put writer's P&L is premium + what comes back - what was locked
            (, uint256 plainBack) = _split(s, size);
            cashFlow[msg.sender][id] += int256(plainBack) - int256(_collateral(s, size));
        }
        emit Redeemed(msg.sender, id, size, returned);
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

    function seriesAt(uint256 i) external view returns (uint256 id, Series memory s) {
        id = allSeries[i];
        s = seriesInfo[id];
    }

    /// @notice Open orders with ids in [from, to), for indexers / the order book view.
    function getOrders(uint256 from, uint256 to) external view returns (uint256[] memory ids, Order[] memory out) {
        if (to > nextOrderId) to = nextOrderId;
        uint256 n;
        for (uint256 i = from; i < to; ++i) if (orders[i].maker != address(0)) ++n;
        ids = new uint256[](n);
        out = new Order[](n);
        uint256 j;
        for (uint256 i = from; i < to; ++i) {
            if (orders[i].maker == address(0)) continue;
            ids[j] = i;
            out[j++] = orders[i];
        }
    }

    /// @notice Collateral `size` options lock: stock-token units for calls, cash units for puts.
    function collateralFor(uint256 id, uint256 size) external view returns (uint256) {
        return _collateral(_series(id), size);
    }

    /// @notice Platform fee a taker would pay to open `size` for `cash` of premium.
    function feeFor(uint256 size, uint256 cash) external view returns (uint256) {
        return _fee(size, cash);
    }

    function isExpiry(uint256 expiry) public pure returns (bool) {
        return expiry % WEEK == EXPIRY_OFFSET;
    }

    function strikeStep(uint256 strike) public pure returns (uint256) {
        if (strike < 10e8) return 0.25e8;
        if (strike < 50e8) return 0.5e8;
        if (strike < 100e8) return 1e8;
        if (strike < 250e8) return 2.5e8;
        if (strike < 500e8) return 5e8;
        if (strike < 1000e8) return 10e8;
        return 25e8;
    }

    // ------------------------------------------------------------------ internal

    function _seriesFor(address underlying, uint256 strike, uint256 expiry, bool isCall) internal returns (uint256 id) {
        id = seriesId(underlying, strike, expiry, isCall);
        Series storage s = seriesInfo[id];
        if (s.underlying != address(0)) {
            if (block.timestamp >= s.expiry) revert Expired(id);
            return id;
        }
        if (underlyingDecimals[underlying] == 0) revert NotListed(underlying);
        if (!isExpiry(expiry) || expiry <= block.timestamp || expiry > block.timestamp + maxExpiry) revert BadExpiry(expiry);
        if (strike == 0 || strike > type(uint128).max || strike % strikeStep(strike) != 0) revert BadStrike(strike);
        uint256 spot = feed.price(underlying);
        if (spot == 0) revert StalePrice(underlying);
        if (strike * 10_000 < spot * (10_000 - moneynessBandBps) || strike * 10_000 > spot * (10_000 + moneynessBandBps)) {
            revert BadStrike(strike);
        }
        seriesInfo[id] = Series(underlying, uint64(expiry), isCall, false, uint128(strike), 0, 0);
        allSeries.push(id);
        emit SeriesCreated(id, underlying, strike, expiry, isCall);
    }

    function _writePair(address writer, address longTo, uint256 id, uint256 size) internal {
        if (size < MIN_SIZE) revert SizeTooSmall();
        Series storage s = seriesInfo[id];
        if (block.timestamp >= s.expiry) revert Expired(id);
        uint256 amount = _collateral(s, size);
        if (s.isCall) IERC20(s.underlying).safeTransferFrom(writer, address(this), amount);
        else cashToken.safeTransferFrom(writer, address(this), amount);
        shortSize[writer][id] += size;
        s.openInterest += size;
        _update(address(0), longTo, _one(id), _one(size));
        emit Written(writer, id, size, amount);
    }

    function _closePair(address writer, uint256 id, uint256 size) internal {
        if (size == 0) return;
        Series storage s = _series(id);
        if (s.settled) revert Expired(id);
        uint256 short = shortSize[writer][id];
        if (short < size) revert InsufficientShort(short, size);
        _burn(writer, id, size);
        shortSize[writer][id] = short - size;
        s.openInterest -= size;
        uint256 amount = (s.isCall ? _sharesFor(s, size) : _cashFor(s, size));
        _pay(s, writer, amount);
        emit PairClosed(writer, id, size, amount);
    }

    /// @dev Close whatever pair an account now holds in `id` (it bought back options it had written).
    function _autoClose(address account, uint256 id) internal {
        uint256 short = shortSize[account][id];
        // After settlement the long is exercised and the short redeemed separately (e.g. an ask cancelled post-expiry).
        if (seriesInfo[id].settled) return;
        if (short == 0) return _autoCloseHedged(account, id);
        uint256 bal = balanceOf(account, id);
        _closePair(account, id, bal < short ? bal : short);
        _autoCloseHedged(account, id);
    }

    function _autoCloseHedged(address account, uint256 id) internal {
        uint256 hs = hedges[account][id].size;
        if (hs == 0 || seriesInfo[id].settled) return;
        uint256 bal = balanceOf(account, id);
        _closeHedged(account, id, bal < hs ? bal : hs);
    }

    /// @dev Locked when writing: rounded up. Released by closing a pair: rounded down, so dust stays as a buffer.
    function _collateral(Series storage s, uint256 size) internal view returns (uint256) {
        if (s.isCall) return _ceilDiv(size * 10 ** underlyingDecimals[s.underlying], 1e18);
        return _ceilDiv(size * s.strike * 10 ** cashDecimals, 1e26);
    }

    function _sharesFor(Series storage s, uint256 size) internal view returns (uint256) {
        return (size * 10 ** underlyingDecimals[s.underlying]) / 1e18;
    }

    function _cashFor(Series storage s, uint256 size) internal view returns (uint256) {
        return (size * s.strike * 10 ** cashDecimals) / 1e26;
    }

    /// @dev (holder payout, writer remainder) for `size` of a settled series, each rounded down.
    function _split(Series storage s, uint256 size) internal view returns (uint256 toHolder, uint256 toWriter) {
        uint256 px = s.settlementPrice;
        uint256 k = s.strike;
        if (s.isCall) {
            uint256 shares = _sharesFor(s, size);
            toHolder = px > k ? (shares * (px - k)) / px : 0;
            toWriter = px > k ? (shares * k) / px : shares;
        } else {
            uint256 intrinsic = k > px ? k - px : 0;
            toHolder = (size * intrinsic * 10 ** cashDecimals) / 1e26;
            toWriter = (size * (k - intrinsic) * 10 ** cashDecimals) / 1e26;
        }
    }

    function _pay(Series storage s, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (s.isCall) IERC20(s.underlying).safeTransfer(to, amount);
        else cashToken.safeTransfer(to, amount);
    }

    function _fee(uint256 size, uint256 cash) internal view returns (uint256 fee) {
        if (treasury == address(0)) return 0;
        fee = (size * openFeePerShare) / 1e18;
        if (fee < minFee) fee = minFee;
        if (fee > maxFee) fee = maxFee;
        if (fee > cash) fee = cash; // never more than the premium itself
    }

    function _payFee(uint256 fee) internal {
        if (fee == 0) return;
        cashToken.safeTransfer(treasury, fee);
        feesCollected += fee;
    }

    function _series(uint256 id) internal view returns (Series storage s) {
        s = seriesInfo[id];
        if (s.underlying == address(0)) revert UnknownSeries(id);
    }

    function _one(uint256 v) internal pure returns (uint256[] memory a) {
        a = new uint256[](1);
        a[0] = v;
    }

    function _ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }
}
