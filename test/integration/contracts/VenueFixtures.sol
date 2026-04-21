// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract FixtureToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

// Runs at each real router address on an isolated Anvil node. Each token/venue
// pair has an independent rate and pays output from its own funded inventory.
contract FixtureVenue {
    mapping(address => uint256) private numerator;
    mapping(address => uint256) private denominator;

    function setRate(address tokenIn, uint256 num, uint256 den) external {
        numerator[tokenIn] = num;
        denominator[tokenIn] = den;
    }

    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts) {
        require(path.length == 2, "invalid path");
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = amountIn * numerator[path[0]] / denominator[path[0]];
    }

    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 minOut,
        address[] calldata path,
        address recipient,
        uint256 deadline
    ) external returns (uint256[] memory amounts) {
        require(path.length == 2 && block.timestamp <= deadline, "invalid path or expiry");
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = swap(path[0], path[1], amountIn, minOut, recipient);
    }

    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    struct QuoteParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteParams calldata p) external view returns (uint256, uint160, uint32, uint256) {
        require(p.fee == 500 && p.sqrtPriceLimitX96 == 0, "bad v3 quote");
        return (p.amountIn * numerator[p.tokenIn] / denominator[p.tokenIn], 0, 0, 90_000);
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256) {
        require(block.timestamp <= p.deadline && p.fee == 500 && p.sqrtPriceLimitX96 == 0, "bad v3 params");
        return swap(p.tokenIn, p.tokenOut, p.amountIn, p.amountOutMinimum, p.recipient);
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address recipient)
        private returns (uint256 amountOut)
    {
        amountOut = amountIn * numerator[tokenIn] / denominator[tokenIn];
        require(amountOut >= minOut, "slippage");
        FixtureToken(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        FixtureToken(tokenOut).transfer(recipient, amountOut);
    }
}
