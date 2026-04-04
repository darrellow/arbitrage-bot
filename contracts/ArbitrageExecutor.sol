// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address recipient, uint256 amount) external returns (bool);
}

interface IV2Router {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address recipient,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

interface IV3SwapRouter {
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

    function exactInputSingle(ExactInputSingleParams calldata params)
        external payable returns (uint256 amountOut);
}

/// @notice Trades the contract's WETH inventory on two Ethereum mainnet venues.
contract ArbitrageExecutor {
    address public immutable owner = msg.sender;
    address public constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address public constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address public constant DAI = 0x6B175474E89094C44Da98b954EedeAC495271d0F;

    address private constant UNI_V2 = 0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D;
    address private constant SUSHI_V2 = 0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F;
    address private constant UNI_V3 = 0xE592427A0AEce92De3Edee1F18E0157C05861564;
    address private constant SHIBA_V1 = 0x03f7724180AA6b939894B5Ca4314783B0b36b329;

    event Executed(
        address indexed token,
        uint8 indexed buyVenue,
        uint8 indexed sellVenue,
        uint256 amountIn,
        uint256 intermediate,
        uint256 profit
    );
    event Withdrawn(address indexed token, uint256 amount);

    error Unauthorized();
    error InvalidRoute();
    error InvalidAmount();
    error Expired();
    error InsufficientFunds();
    error InsufficientOutput();
    error TokenOperationFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    /// @param minProfit Minimum WETH increase. Include the owner's gas budget here.
    function execute(
        address token,
        uint8 buyVenue,
        uint24 buyFee,
        uint8 sellVenue,
        uint24 sellFee,
        uint256 amountIn,
        uint256 minIntermediate,
        uint256 minProfit,
        uint256 deadline
    ) external onlyOwner returns (uint256 profit) {
        if (block.timestamp > deadline) revert Expired();
        if ((token != USDC && token != DAI) || buyVenue == sellVenue) revert InvalidRoute();
        if (amountIn == 0 || minIntermediate == 0 || minProfit == 0) revert InvalidAmount();

        uint256 wethBefore = IERC20(WETH).balanceOf(address(this));
        if (wethBefore < amountIn) revert InsufficientFunds();

        // Sell only the tokens delivered by this trade's first swap.
        uint256 tokenBefore = IERC20(token).balanceOf(address(this));
        _swap(buyVenue, buyFee, WETH, token, amountIn, minIntermediate, deadline);
        uint256 intermediate = IERC20(token).balanceOf(address(this)) - tokenBefore;
        if (intermediate < minIntermediate) revert InsufficientOutput();
        _swap(sellVenue, sellFee, token, WETH, intermediate, amountIn + minProfit, deadline);

        uint256 wethAfter = IERC20(WETH).balanceOf(address(this));
        if (wethAfter < wethBefore + minProfit) revert InsufficientOutput();
        profit = wethAfter - wethBefore;
        emit Executed(token, buyVenue, sellVenue, amountIn, intermediate, profit);
    }

    function withdraw(address token, uint256 amount) external onlyOwner {
        _callToken(token, abi.encodeCall(IERC20.transfer, (owner, amount)));
        emit Withdrawn(token, amount);
    }

    function _swap(
        uint8 venue,
        uint24 fee,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minOut,
        uint256 deadline
    ) private {
        address router = _router(venue, fee);
        _callToken(tokenIn, abi.encodeCall(IERC20.approve, (router, amountIn)));
        if (router == UNI_V3) {
            IV3SwapRouter(router).exactInputSingle(IV3SwapRouter.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: fee,
                recipient: address(this),
                deadline: deadline,
                amountIn: amountIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            }));
        } else {
            address[] memory path = new address[](2);
            path[0] = tokenIn;
            path[1] = tokenOut;
            IV2Router(router).swapExactTokensForTokens(amountIn, minOut, path, address(this), deadline);
        }
        // A v3 swap can consume less than the full input at a price boundary.
        _callToken(tokenIn, abi.encodeCall(IERC20.approve, (router, 0)));
    }

    function _router(uint8 venue, uint24 fee) private pure returns (address) {
        if (venue == 2 && (fee == 100 || fee == 500 || fee == 3000 || fee == 10000)) return UNI_V3;
        if (fee != 0) revert InvalidRoute();
        if (venue == 0) return UNI_V2;
        if (venue == 1) return SUSHI_V2;
        if (venue == 3) return SHIBA_V1;
        revert InvalidRoute();
    }

    function _callToken(address token, bytes memory data) private {
        if (token.code.length == 0) revert TokenOperationFailed();
        (bool success, bytes memory result) = token.call(data);
        if (!success || (result.length != 0 && !abi.decode(result, (bool)))) revert TokenOperationFailed();
    }
}
