// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice B-20 stand-in with role-free mint and caller-balance burn, so the real StockExchange can issue it (tests only).
contract MintBurnToken is ERC20 {
    uint8 internal immutable dec;

    constructor(string memory name_, uint8 decimals_) ERC20(name_, name_) {
        dec = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }
}
