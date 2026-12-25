// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IntentSettlement} from "../src/settlement/IntentSettlement.sol";
import {UniswapV3PathAdapter} from "../src/adapters/UniswapV3PathAdapter.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";

interface IRouterOf {
    function router() external view returns (address);
}

/// @notice Multi-hop trades through the LIVE Settlement V2 on a LOCAL fork of Base mainnet
///         (real pools, real tokens, real Universal Router). Nothing is broadcast.
///         Skips if BASE_RPC_URL is not set.
contract UniswapV3PathAdapterForkTest is Test {
    address constant SETTLEMENT = 0xeF913A73c8279987eE9a5f549593e7029a7Ac48E; // live V2
    address constant OLD_ADAPTER = 0x631B038B3Cf7Ac5f513dC74750345E48beceBCC0; // to read the Universal Router
    address constant OWNER = 0x7Ab2EDb61850F8C0E60fd02e462dC169b5f7cb53; // owner + fee recipient
    address constant RELAYER = 0xcd3635cF53eBEFAf433b04c49245cc4b4B86a441;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant SIMMA = 0xfcB4Ac2cb9266E00C44B8e1b872B92a04Cd28156;
    address constant BRETT = 0x532f27101965dd16442E59d40670FaF5eBB142E4;
    address constant SIMMA_USDC_POOL = 0x39dFa56056a92cf43bdfF15c845f696495eD0625; // holds USDC (fork funding)

    bytes32 constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 constant USER_PK = 0xB0B5EED; // fresh wallet
    address user;
    IntentSettlement settlement;
    UniswapV3PathAdapter adapter;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        assertEq(block.chainid, 8453, "must fork Base mainnet");
        user = vm.addr(USER_PK);
        settlement = IntentSettlement(SETTLEMENT);

        address[] memory connectors = new address[](2);
        connectors[0] = USDC;
        connectors[1] = WETH;
        adapter = new UniswapV3PathAdapter(OWNER, IRouterOf(OLD_ADAPTER).router(), connectors);

        vm.prank(OWNER); // fork only: what the real owner tx will do after deployment
        settlement.setAdapterAllowed(address(adapter), true);
    }

    // ---- helpers ----
    function _path3(address a, uint24 f1, address b, uint24 f2, address c) internal pure returns (bytes memory) {
        return abi.encodePacked(a, f1, b, f2, c);
    }

    function _path4(address a, uint24 f1, address b, uint24 f2, address c, uint24 f3, address d)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(a, f1, b, f2, c, f3, d);
    }

    function _intent(address tIn, address tOut, uint256 amountIn, uint256 minOut, bytes memory path, uint256 nonce)
        internal
        view
        returns (IntentSettlement.SwapIntent memory)
    {
        return IntentSettlement.SwapIntent({
            signer: user,
            adapter: address(adapter),
            tokenIn: tIn,
            tokenOut: tOut,
            amountIn: amountIn,
            minAmountOut: minOut,
            deadline: block.timestamp + 600,
            nonce: nonce,
            adapterData: abi.encode(path, block.timestamp + 600)
        });
    }

    function _sign(IntentSettlement.SwapIntent memory it) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                settlement.SWAP_INTENT_TYPEHASH(),
                it.signer, it.adapter, it.tokenIn, it.tokenOut, it.amountIn, it.minAmountOut,
                it.deadline, it.nonce, keccak256(it.adapterData)
            )
        );
        bytes32 domainSep = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256(bytes("SimmaIntentSettlement")), keccak256(bytes("1")), block.chainid, SETTLEMENT)
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_PK, keccak256(abi.encodePacked("\x19\x01", domainSep, structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _fund(address token, uint256 amount) internal {
        vm.prank(token == SIMMA ? OWNER : SIMMA_USDC_POOL);
        IERC20Minimal(token).transfer(user, amount);
        vm.prank(user);
        IERC20Minimal(token).approve(SETTLEMENT, amount);
    }

    function _run(IntentSettlement.SwapIntent memory it, string memory label) internal {
        uint256 feeBefore = IERC20Minimal(it.tokenOut).balanceOf(OWNER);
        uint256 userBefore = IERC20Minimal(it.tokenOut).balanceOf(user);
        bytes memory sig = _sign(it);
        vm.prank(RELAYER);
        uint256 gross = settlement.execute(it, sig);
        uint256 fee = (gross * 30) / 10_000;
        assertGt(gross, 0, "received output");
        assertEq(IERC20Minimal(it.tokenOut).balanceOf(user) - userBefore, gross - fee, "user net");
        assertEq(IERC20Minimal(it.tokenOut).balanceOf(OWNER) - feeBefore, fee, "fee to recipient");
        assertEq(IERC20Minimal(it.tokenOut).balanceOf(SETTLEMENT), 0, "settlement holds no output");
        assertEq(IERC20Minimal(it.tokenIn).balanceOf(SETTLEMENT), 0, "settlement holds no input");
        assertEq(IERC20Minimal(it.tokenOut).balanceOf(address(adapter)), 0, "adapter holds no output");
        assertEq(IERC20Minimal(it.tokenIn).balanceOf(address(adapter)), 0, "adapter holds no input");
        assertEq(IERC20Minimal(USDC).balanceOf(address(adapter)), 0, "adapter holds no USDC");
        assertEq(IERC20Minimal(WETH).balanceOf(address(adapter)), 0, "adapter holds no WETH");
        emit log_named_uint(string.concat(label, " gross out (wei)"), gross);
    }

    // ---- trades ----
    function test_Fork_2hop_SimmaToWeth() public {
        _fund(SIMMA, 1_000e18);
        _run(_intent(SIMMA, WETH, 1_000e18, 1, _path3(SIMMA, 3000, USDC, 500, WETH), 1), "SIMMA->USDC->WETH");
    }

    function test_Fork_2hop_UsdcToBrett() public {
        _fund(USDC, 1_000_000); // 1 USDC
        _run(_intent(USDC, BRETT, 1_000_000, 1, _path3(USDC, 500, WETH, 10000, BRETT), 1), "USDC->WETH->BRETT");
    }

    function test_Fork_3hop_SimmaToBrett() public {
        _fund(SIMMA, 1_000e18);
        _run(
            _intent(SIMMA, BRETT, 1_000e18, 1, _path4(SIMMA, 3000, USDC, 500, WETH, 10000, BRETT), 1),
            "SIMMA->USDC->WETH->BRETT"
        );
    }

    function test_Fork_3hop_BrettToSimma() public {
        _fund(USDC, 1_000_000);
        _run(_intent(USDC, BRETT, 1_000_000, 1, _path3(USDC, 500, WETH, 10000, BRETT), 1), "setup USDC->BRETT");
        uint256 b = IERC20Minimal(BRETT).balanceOf(user);
        vm.prank(user);
        IERC20Minimal(BRETT).approve(SETTLEMENT, b);
        _run(
            _intent(BRETT, SIMMA, b, 1, _path4(BRETT, 10000, WETH, 500, USDC, 3000, SIMMA), 2),
            "BRETT->WETH->USDC->SIMMA"
        );
    }

    // ---- protections ----
    function test_Fork_Revert_PathChangedAfterSigning() public {
        _fund(USDC, 1_000_000);
        IntentSettlement.SwapIntent memory it = _intent(USDC, BRETT, 1_000_000, 1, _path3(USDC, 500, WETH, 10000, BRETT), 1);
        bytes memory sig = _sign(it);
        it.adapterData = abi.encode(_path3(USDC, 3000, WETH, 3000, BRETT), it.deadline); // tampered route
        vm.prank(RELAYER);
        vm.expectRevert();
        settlement.execute(it, sig);
    }

    function test_Fork_Revert_MinOutNotMet() public {
        _fund(USDC, 1_000_000);
        IntentSettlement.SwapIntent memory it =
            _intent(USDC, BRETT, 1_000_000, type(uint128).max, _path3(USDC, 500, WETH, 10000, BRETT), 1);
        bytes memory sig = _sign(it);
        vm.prank(RELAYER);
        vm.expectRevert();
        settlement.execute(it, sig);
    }

    function test_Fork_Revert_UnapprovedConnector() public {
        _fund(SIMMA, 1_000e18);
        IntentSettlement.SwapIntent memory it =
            _intent(SIMMA, WETH, 1_000e18, 1, _path3(SIMMA, 10000, BRETT, 10000, WETH), 1); // BRETT is not a connector
        bytes memory sig = _sign(it);
        vm.prank(RELAYER);
        vm.expectRevert(abi.encodeWithSelector(UniswapV3PathAdapter.ConnectorNotAllowed.selector, BRETT));
        settlement.execute(it, sig);
    }

    function test_Fork_OnlyOwnerCanConfigure() public {
        vm.expectRevert();
        adapter.setConnectorAllowed(BRETT, true);
        vm.expectRevert();
        adapter.setFeeAllowed(2500, true);
        assertEq(adapter.owner(), OWNER);
    }
}
