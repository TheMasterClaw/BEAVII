// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice 6-decimal test cash token with open minting (tests only).
contract MockCash is ERC20 {
    constructor() ERC20("Mock USD", "mUSD") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice Stand-in for StockExchange's price / priceUpdatedAt (tests only).
contract MockFeed {
    mapping(address => uint256) public price;
    mapping(address => uint256) public priceUpdatedAt;

    function set(address token, uint256 p) external {
        price[token] = p;
        priceUpdatedAt[token] = block.timestamp;
    }
}

/// @notice 8-decimal stock token with open minting, like the B-20 test stocks (tests only).
contract MockStock is ERC20 {
    constructor() ERC20("Mock Tesla", "mTSLA") {}

    function decimals() public pure override returns (uint8) {
        return 8;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
