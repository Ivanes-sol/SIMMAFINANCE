// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {UniswapV3PathAdapter} from "../src/adapters/UniswapV3PathAdapter.sol";

interface IRouterOf {
    function router() external view returns (address);
}

/// @notice Deploys UniswapV3PathAdapter ONLY (owner 0x7Ab2…cb53, same Universal Router as the live adapter,
///         connectors USDC + WETH). Allowlisting it in Settlement V2 is a separate, verified owner tx.
/// @dev Without --broadcast this is a dry run (simulation only, nothing is sent).
contract DeployPathAdapter is Script {
    address constant EXPECTED_OWNER = 0x7Ab2EDb61850F8C0E60fd02e462dC169b5f7cb53;
    address constant OLD_ADAPTER = 0x631B038B3Cf7Ac5f513dC74750345E48beceBCC0;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant WETH = 0x4200000000000000000000000000000000000006;

    function run() external returns (UniswapV3PathAdapter adapter) {
        require(block.chainid == 8453, "not Base mainnet");
        require(msg.sender == EXPECTED_OWNER, "sender is not the expected owner");
        address router = IRouterOf(OLD_ADAPTER).router();
        require(router != address(0), "router zero");
        address[] memory connectors = new address[](2);
        connectors[0] = USDC;
        connectors[1] = WETH;

        vm.startBroadcast();
        adapter = new UniswapV3PathAdapter(EXPECTED_OWNER, router, connectors);
        vm.stopBroadcast();

        require(adapter.owner() == EXPECTED_OWNER, "owner mismatch");
        require(address(adapter.router()) == router, "router mismatch");
        require(adapter.connectorAllowed(USDC) && adapter.connectorAllowed(WETH), "connectors");
        require(adapter.feeAllowed(100) && adapter.feeAllowed(500) && adapter.feeAllowed(3000) && adapter.feeAllowed(10000), "fees");

        console2.log("UniswapV3PathAdapter:", address(adapter));
        console2.log("owner:", adapter.owner());
        console2.log("router:", router);
    }
}
