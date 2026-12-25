// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IAdapter} from "../interfaces/IAdapter.sol";
import {IERC20Minimal} from "../interfaces/IERC20Minimal.sol";

import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Adapter that executes a DEX-aggregator route (e.g. KyberSwap MetaAggregationRouterV2) for one intent.
/// @dev Funds flow: pull tokenIn from the caller (IntentSettlement), approve EXACTLY amountIn to an allowlisted
///      router, call it with the route calldata, reset the approval to 0. Output must land at `recipient`
///      (Settlement), measured by balance delta. Safety checks on every call:
///        - router is allowlisted by the owner
///        - route deadline not passed
///        - the whole input was spent (no tokenIn left behind in the adapter)
///        - output >= minAmountOut (Settlement checks this again)
///      The user signs keccak256(adapterData) in the intent, so router + calldata cannot change after signing.
///      The adapter holds no funds between calls and never approves more than the current trade.
contract AggregatorAdapter is IAdapter, Ownable2Step {
    error RouterNotAllowed(address router);
    error RouteExpired(uint256 deadline);
    error RouterCallFailed(bytes reason);
    error InputNotFullySpent(uint256 leftover);
    error InsufficientOutput(uint256 amountOut, uint256 minAmountOut);
    error SameToken();

    event RouterAllowedSet(address router, bool allowed);

    mapping(address => bool) public routerAllowed;

    constructor(address initialOwner, address[] memory routers) Ownable(initialOwner) {
        for (uint256 i = 0; i < routers.length; ++i) {
            routerAllowed[routers[i]] = true;
            emit RouterAllowedSet(routers[i], true);
        }
    }

    function setRouterAllowed(address router, bool allowed) external onlyOwner {
        routerAllowed[router] = allowed;
        emit RouterAllowedSet(router, allowed);
    }

    /// @dev data encoding: abi.encode(address router, bytes callData, uint256 deadline)
    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata data
    ) external returns (uint256 amountOut) {
        if (tokenIn == tokenOut) revert SameToken();
        (address router, bytes memory callData, uint256 dl) = abi.decode(data, (address, bytes, uint256));
        if (!routerAllowed[router]) revert RouterNotAllowed(router);
        if (block.timestamp > dl) revert RouteExpired(dl);

        uint256 inBefore = IERC20Minimal(tokenIn).balanceOf(address(this));
        _safeTransferFrom(tokenIn, msg.sender, address(this), amountIn);
        _forceApprove(tokenIn, router, amountIn);

        uint256 outBefore = IERC20Minimal(tokenOut).balanceOf(recipient);
        (bool ok, bytes memory ret) = router.call(callData);
        if (!ok) revert RouterCallFailed(ret);
        _forceApprove(tokenIn, router, 0);

        uint256 inAfter = IERC20Minimal(tokenIn).balanceOf(address(this));
        if (inAfter > inBefore) revert InputNotFullySpent(inAfter - inBefore);

        amountOut = IERC20Minimal(tokenOut).balanceOf(recipient) - outBefore;
        if (amountOut < minAmountOut) revert InsufficientOutput(amountOut, minAmountOut);
    }

    // Handles tokens that require allowance to be zero before changing it (e.g. USDT-style).
    function _forceApprove(address token, address spender, uint256 value) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20Minimal.approve.selector, spender, value));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) {
            _callApprove(token, spender, 0);
            _callApprove(token, spender, value);
        }
    }

    function _callApprove(address token, address spender, uint256 value) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20Minimal.approve.selector, spender, value));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "approve failed");
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) internal {
        (bool ok, bytes memory ret) =
            token.call(abi.encodeWithSelector(IERC20Minimal.transferFrom.selector, from, to, value));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transferFrom failed");
    }
}
