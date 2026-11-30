// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

interface IListingExchange {
    function isListed(address token) external view returns (bool);
    function setListed(address[] calldata tokens, bool listed) external;
}

/// @title AssetLister
/// @notice Owner of the StockExchange, so user-imported Base tokens can be listed by the protocol agent without the
///         deployer key ever living on the web server.
///         - Listers (the agent key) may only LIST, at most `maxPerDay` tokens per rolling day. They cannot delist,
///           set prices, change the factory or anything else an exchange owner can do.
///         - The owner (deployer) keeps every exchange-owner power through `execute`, including handing ownership
///           of the exchange back (`execute(abi.encodeCall(Ownable.transferOwnership, (newOwner)))`).
contract AssetLister is Ownable {
    IListingExchange public immutable exchange;
    mapping(address => bool) public authorizedListers;
    uint256 public maxPerDay = 50;
    uint256 public windowStart;
    uint256 public listedInWindow;

    event ListerUpdated(address indexed lister, bool authorized);
    event MaxPerDayUpdated(uint256 maxPerDay);
    event Executed(bytes data, bytes result);

    error NotLister();
    error DailyCapReached();
    error CallFailed(bytes reason);

    constructor(address exchange_, address lister_, address owner_) Ownable(owner_) {
        exchange = IListingExchange(exchange_);
        if (lister_ != address(0)) {
            authorizedListers[lister_] = true;
            emit ListerUpdated(lister_, true);
        }
    }

    function setLister(address lister, bool authorized) external onlyOwner {
        authorizedListers[lister] = authorized;
        emit ListerUpdated(lister, authorized);
    }

    function setMaxPerDay(uint256 max) external onlyOwner {
        maxPerDay = max;
        emit MaxPerDayUpdated(max);
    }

    /// @notice List tokens on the exchange. Already-listed tokens are skipped and don't count toward the cap.
    function list(address[] calldata tokens) external {
        if (!authorizedListers[msg.sender] && msg.sender != owner()) revert NotLister();
        if (block.timestamp >= windowStart + 1 days) {
            windowStart = block.timestamp;
            listedInWindow = 0;
        }
        address[] memory fresh = new address[](tokens.length);
        uint256 n;
        for (uint256 i; i < tokens.length; ++i) if (!exchange.isListed(tokens[i])) fresh[n++] = tokens[i];
        if (n == 0) return;
        if (msg.sender != owner()) {
            listedInWindow += n;
            if (listedInWindow > maxPerDay) revert DailyCapReached();
        }
        assembly {
            mstore(fresh, n)
        }
        exchange.setListed(fresh, true);
    }

    /// @notice Any exchange-owner call (setListed, setFactory, setAgentAuthorization, transferOwnership, ...).
    function execute(bytes calldata data) external onlyOwner returns (bytes memory result) {
        bool ok;
        (ok, result) = address(exchange).call(data);
        if (!ok) revert CallFailed(result);
        emit Executed(data, result);
    }
}
