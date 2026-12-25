// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {AggregatorAdapter} from "../src/adapters/AggregatorAdapter.sol";

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    function mint(address to, uint256 v) external { balanceOf[to] += v; }
    function transfer(address to, uint256 v) external returns (bool) { balanceOf[msg.sender] -= v; balanceOf[to] += v; return true; }
    function approve(address s, uint256 v) external returns (bool) { allowance[msg.sender][s] = v; return true; }
    function transferFrom(address f, address t, uint256 v) external returns (bool) {
        allowance[f][msg.sender] -= v; balanceOf[f] -= v; balanceOf[t] += v; return true;
    }
}

contract MockAggRouter {
    function swap(address tIn, address tOut, uint256 amtIn, uint256 amtOut, address to) external {
        MockToken(tIn).transferFrom(msg.sender, address(this), amtIn); MockToken(tOut).mint(to, amtOut);
    }
    function swapHalf(address tIn, address tOut, uint256 amtIn, uint256 amtOut, address to) external {
        MockToken(tIn).transferFrom(msg.sender, address(this), amtIn / 2); MockToken(tOut).mint(to, amtOut);
    }
    function swapGreedy(address tIn, address tOut, uint256 amtIn, uint256 amtOut, address to) external {
        MockToken(tIn).transferFrom(msg.sender, address(this), amtIn + 1); MockToken(tOut).mint(to, amtOut);
    }
    function boom() external pure { revert("router says no"); }
}

/// @notice Unit tests (no network): AggregatorAdapter safety checks with mock tokens and a mock router.
contract AggregatorAdapterTest is Test {
    AggregatorAdapter agg;
    MockToken tin;
    MockToken tout;
    MockAggRouter router;
    MockAggRouter router2;
    address owner = address(0xA11CE);
    address settlement = address(0x5E77);
    address recipient = address(0xBEEF);
    uint256 constant AMT = 1000e18;
    uint256 constant OUT = 500e18;

    function setUp() public {
        tin = new MockToken();
        tout = new MockToken();
        router = new MockAggRouter();
        router2 = new MockAggRouter();
        address[] memory rs = new address[](1);
        rs[0] = address(router);
        agg = new AggregatorAdapter(owner, rs);
        tin.mint(settlement, 10 * AMT);
        vm.prank(settlement);
        tin.approve(address(agg), type(uint256).max);
    }

    function _data(address r, bytes memory cd, uint256 dl) internal pure returns (bytes memory) {
        return abi.encode(r, cd, dl);
    }

    function _swapCd(address to) internal view returns (bytes memory) {
        return abi.encodeCall(MockAggRouter.swap, (address(tin), address(tout), AMT, OUT, to));
    }

    function _call(address tIn, address tOut, uint256 minOut, bytes memory data) internal returns (uint256) {
        vm.prank(settlement);
        return agg.swapExactIn(tIn, tOut, AMT, minOut, recipient, data);
    }

    function test_GoodSwap_OutputToRecipient_NoLeftovers_ApprovalReset() public {
        uint256 out = _call(address(tin), address(tout), OUT, _data(address(router), _swapCd(recipient), block.timestamp + 60));
        assertEq(out, OUT);
        assertEq(tout.balanceOf(recipient), OUT);
        assertEq(tin.balanceOf(address(agg)), 0);
        assertEq(tin.allowance(address(agg), address(router)), 0);
    }

    function test_Revert_RouterNotAllowed() public {
        bytes memory d = _data(address(router2), _swapCd(recipient), block.timestamp + 60);
        vm.expectRevert(abi.encodeWithSelector(AggregatorAdapter.RouterNotAllowed.selector, address(router2)));
        _call(address(tin), address(tout), OUT, d);
    }

    function test_Revert_Expired() public {
        uint256 dl = block.timestamp - 1;
        bytes memory d = _data(address(router), _swapCd(recipient), dl);
        vm.expectRevert(abi.encodeWithSelector(AggregatorAdapter.RouteExpired.selector, dl));
        _call(address(tin), address(tout), OUT, d);
    }

    function test_Revert_SameToken() public {
        bytes memory d = _data(address(router), _swapCd(recipient), block.timestamp + 60);
        vm.expectRevert(AggregatorAdapter.SameToken.selector);
        _call(address(tin), address(tin), OUT, d);
    }

    function test_Revert_InputLeftBehind() public {
        bytes memory cd = abi.encodeCall(MockAggRouter.swapHalf, (address(tin), address(tout), AMT, OUT, recipient));
        vm.expectRevert(abi.encodeWithSelector(AggregatorAdapter.InputNotFullySpent.selector, AMT / 2));
        _call(address(tin), address(tout), OUT, _data(address(router), cd, block.timestamp + 60));
    }

    function test_Revert_RouterTakesMoreThanApproved() public {
        bytes memory cd = abi.encodeCall(MockAggRouter.swapGreedy, (address(tin), address(tout), AMT, OUT, recipient));
        bytes memory d = _data(address(router), cd, block.timestamp + 60);
        vm.expectRevert(); // RouterCallFailed(underflow in the token's allowance)
        _call(address(tin), address(tout), OUT, d);
    }

    function test_Revert_RouterReverts() public {
        bytes memory d = _data(address(router), abi.encodeCall(MockAggRouter.boom, ()), block.timestamp + 60);
        vm.expectRevert();
        _call(address(tin), address(tout), OUT, d);
    }

    function test_Revert_OutputSentElsewhere() public {
        bytes memory d = _data(address(router), _swapCd(address(0xDEAD)), block.timestamp + 60);
        vm.expectRevert(abi.encodeWithSelector(AggregatorAdapter.InsufficientOutput.selector, 0, OUT));
        _call(address(tin), address(tout), OUT, d);
    }

    function test_Revert_BelowMinimum() public {
        bytes memory d = _data(address(router), _swapCd(recipient), block.timestamp + 60);
        vm.expectRevert(abi.encodeWithSelector(AggregatorAdapter.InsufficientOutput.selector, OUT, OUT + 1));
        _call(address(tin), address(tout), OUT + 1, d);
    }

    function test_OnlyOwnerCanAllowRouters() public {
        vm.expectRevert();
        agg.setRouterAllowed(address(router2), true);
        vm.prank(owner);
        agg.setRouterAllowed(address(router2), true);
        assertTrue(agg.routerAllowed(address(router2)));
    }
}
