// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IAdapter} from "../interfaces/IAdapter.sol";
import {IERC20Minimal} from "../interfaces/IERC20Minimal.sol";
import {IUniversalRouter} from "../interfaces/IUniversalRouter.sol";

import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Adapter that swaps via Uniswap Universal Router: V3 exact-in over a MULTI-HOP path
///         (e.g. SIMMA -0.3%-> USDC -0.05%-> WETH -1%-> BRETT) in one transaction.
/// @dev Same funds flow as UniswapV3Adapter: pull tokenIn from the caller (IntentSettlement), push it to the
///      router, swap with payerIsUser=false, output goes straight to `recipient`; the adapter keeps nothing.
///      Safety checks on every call:
///        - path is well-formed, 1..MAX_HOPS hops, starts with tokenIn and ends with tokenOut
///        - every hop's fee tier is allowlisted
///        - every INTERMEDIATE token is an allowlisted connector (USDC / WETH by default)
///      The user signs keccak256(adapterData) inside the intent, so the path cannot be changed after signing.
contract UniswapV3PathAdapter is IAdapter, Ownable2Step {
    error RouterZero();
    error BadPath(uint256 length);
    error TooManyHops(uint256 hops);
    error PathTokenMismatch();
    error FeeTierNotAllowed(uint24 fee);
    error ConnectorNotAllowed(address token);

    event FeeAllowedSet(uint24 fee, bool allowed);
    event ConnectorAllowedSet(address token, bool allowed);

    uint256 public constant MAX_HOPS = 3;
    uint256 private constant ADDR = 20;
    uint256 private constant HOP = 23; // fee (3) + next token (20)

    IUniversalRouter public immutable router;

    mapping(uint24 => bool) public feeAllowed;
    mapping(address => bool) public connectorAllowed;

    constructor(address initialOwner, address _router, address[] memory connectors) Ownable(initialOwner) {
        if (_router == address(0)) revert RouterZero();
        router = IUniversalRouter(_router);

        feeAllowed[100] = true;
        feeAllowed[500] = true;
        feeAllowed[3000] = true;
        feeAllowed[10000] = true;
        emit FeeAllowedSet(100, true);
        emit FeeAllowedSet(500, true);
        emit FeeAllowedSet(3000, true);
        emit FeeAllowedSet(10000, true);

        for (uint256 i = 0; i < connectors.length; ++i) {
            connectorAllowed[connectors[i]] = true;
            emit ConnectorAllowedSet(connectors[i], true);
        }
    }

    function setFeeAllowed(uint24 fee, bool allowed) external onlyOwner {
        feeAllowed[fee] = allowed;
        emit FeeAllowedSet(fee, allowed);
    }

    function setConnectorAllowed(address token, bool allowed) external onlyOwner {
        connectorAllowed[token] = allowed;
        emit ConnectorAllowedSet(token, allowed);
    }

    /// @dev data encoding: abi.encode(bytes path, uint256 deadline)
    ///      path = abi.encodePacked(tokenIn, fee0, token1, fee1, ..., tokenOut)
    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata data
    ) external returns (uint256 amountOut) {
        (bytes memory path, uint256 dl) = abi.decode(data, (bytes, uint256));
        validatePath(path, tokenIn, tokenOut);

        _safeTransferFrom(tokenIn, msg.sender, address(this), amountIn);
        _safeTransfer(tokenIn, address(router), amountIn);

        bytes memory commands = hex"00"; // V3_SWAP_EXACT_IN
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(recipient, amountIn, minAmountOut, path, false);

        uint256 balBefore = IERC20Minimal(tokenOut).balanceOf(recipient);
        router.execute(commands, inputs, dl);
        amountOut = IERC20Minimal(tokenOut).balanceOf(recipient) - balBefore;
    }

    /// @notice Reverts unless `path` is a valid, allowlisted route from tokenIn to tokenOut.
    function validatePath(bytes memory path, address tokenIn, address tokenOut) public view {
        uint256 len = path.length;
        if (len < ADDR + HOP || (len - ADDR) % HOP != 0) revert BadPath(len);
        uint256 hops = (len - ADDR) / HOP;
        if (hops > MAX_HOPS) revert TooManyHops(hops);
        if (_addressAt(path, 0) != tokenIn || _addressAt(path, len - ADDR) != tokenOut) revert PathTokenMismatch();
        for (uint256 i = 0; i < hops; ++i) {
            uint256 off = ADDR + i * HOP;
            uint24 fee = _feeAt(path, off);
            if (!feeAllowed[fee]) revert FeeTierNotAllowed(fee);
            if (i + 1 < hops) {
                address mid = _addressAt(path, off + 3);
                if (!connectorAllowed[mid]) revert ConnectorNotAllowed(mid);
            }
        }
    }

    function _addressAt(bytes memory b, uint256 start) private pure returns (address a) {
        assembly {
            a := shr(96, mload(add(add(b, 0x20), start)))
        }
    }

    function _feeAt(bytes memory b, uint256 start) private pure returns (uint24 f) {
        assembly {
            f := shr(232, mload(add(add(b, 0x20), start)))
        }
    }

    function _safeTransfer(address token, address to, uint256 value) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20Minimal.transfer.selector, to, value));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer failed");
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) internal {
        (bool ok, bytes memory ret) =
            token.call(abi.encodeWithSelector(IERC20Minimal.transferFrom.selector, from, to, value));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transferFrom failed");
    }
}
