// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {UniswapV3PathAdapter} from "../src/adapters/UniswapV3PathAdapter.sol";

/// @notice Unit tests (no network): path validation of UniswapV3PathAdapter.
contract UniswapV3PathAdapterTest is Test {
    UniswapV3PathAdapter ad;
    address owner = address(0xA11CE);
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant SIMMA = 0xfcB4Ac2cb9266E00C44B8e1b872B92a04Cd28156;
    address constant BRETT = 0x532f27101965dd16442E59d40670FaF5eBB142E4;
    address constant X = address(0x1111);

    function setUp() public {
        address[] memory c = new address[](2);
        c[0] = USDC;
        c[1] = WETH;
        ad = new UniswapV3PathAdapter(owner, address(1), c);
    }

    function test_Valid_1_2_3_Hops() public view {
        ad.validatePath(abi.encodePacked(SIMMA, uint24(3000), USDC), SIMMA, USDC);
        ad.validatePath(abi.encodePacked(USDC, uint24(500), WETH, uint24(10000), BRETT), USDC, BRETT);
        ad.validatePath(abi.encodePacked(SIMMA, uint24(3000), USDC, uint24(500), WETH, uint24(10000), BRETT), SIMMA, BRETT);
    }

    function test_Revert_TooManyHops() public {
        bytes memory p = abi.encodePacked(SIMMA, uint24(3000), USDC, uint24(500), WETH, uint24(500), USDC, uint24(10000), BRETT);
        vm.expectRevert(abi.encodeWithSelector(UniswapV3PathAdapter.TooManyHops.selector, 4));
        ad.validatePath(p, SIMMA, BRETT);
    }

    function test_Revert_WrongStartOrEnd() public {
        bytes memory p = abi.encodePacked(USDC, uint24(500), WETH, uint24(10000), BRETT);
        vm.expectRevert(UniswapV3PathAdapter.PathTokenMismatch.selector);
        ad.validatePath(p, SIMMA, BRETT);
        vm.expectRevert(UniswapV3PathAdapter.PathTokenMismatch.selector);
        ad.validatePath(p, USDC, WETH);
    }

    function test_Revert_FeeNotAllowed() public {
        vm.expectRevert(abi.encodeWithSelector(UniswapV3PathAdapter.FeeTierNotAllowed.selector, uint24(2500)));
        ad.validatePath(abi.encodePacked(USDC, uint24(2500), WETH), USDC, WETH);
    }

    function test_Revert_ConnectorNotAllowed() public {
        vm.expectRevert(abi.encodeWithSelector(UniswapV3PathAdapter.ConnectorNotAllowed.selector, X));
        ad.validatePath(abi.encodePacked(USDC, uint24(500), X, uint24(3000), BRETT), USDC, BRETT);
    }

    function test_Revert_BadLength() public {
        vm.expectRevert(abi.encodeWithSelector(UniswapV3PathAdapter.BadPath.selector, 2));
        ad.validatePath(hex"1234", USDC, WETH);
        bytes memory odd = abi.encodePacked(USDC, uint24(500), WETH, uint8(0));
        vm.expectRevert(abi.encodeWithSelector(UniswapV3PathAdapter.BadPath.selector, odd.length));
        ad.validatePath(odd, USDC, WETH);
    }

    function test_OnlyOwnerConfigures() public {
        vm.expectRevert();
        ad.setConnectorAllowed(BRETT, true);
        vm.prank(owner);
        ad.setConnectorAllowed(BRETT, true);
        assertTrue(ad.connectorAllowed(BRETT));
    }
}
