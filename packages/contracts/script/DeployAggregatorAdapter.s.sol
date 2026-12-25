// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {AggregatorAdapter} from "../src/adapters/AggregatorAdapter.sol";

/// @notice Deploys AggregatorAdapter ONLY (owner 0x7Ab2…cb53, allowed router: KyberSwap MetaAggregationRouterV2).
///         Allowlisting it in Settlement V2 is a separate, verified owner tx.
/// @dev Without --broadcast this is a dry run (simulation only, nothing is sent).
contract DeployAggregatorAdapter is Script {
    address constant EXPECTED_OWNER = 0x7Ab2EDb61850F8C0E60fd02e462dC169b5f7cb53;
    address constant KYBER_ROUTER = 0x6131B5fae19EA4f9D964eAc0408E4408b66337b5;

    function run() external returns (AggregatorAdapter adapter) {
        require(block.chainid == 8453, "not Base mainnet");
        require(msg.sender == EXPECTED_OWNER, "sender is not the expected owner");
        require(KYBER_ROUTER.code.length > 0, "router has no code");
        address[] memory routers = new address[](1);
        routers[0] = KYBER_ROUTER;

        vm.startBroadcast();
        adapter = new AggregatorAdapter(EXPECTED_OWNER, routers);
        vm.stopBroadcast();

        require(adapter.owner() == EXPECTED_OWNER, "owner mismatch");
        require(adapter.routerAllowed(KYBER_ROUTER), "router not allowed");
        console2.log("AggregatorAdapter:", address(adapter));
        console2.log("owner:", adapter.owner());
    }
}
