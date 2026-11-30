import hardhatToolboxViem from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig } from "hardhat/config";

export default defineConfig({
  plugins: [hardhatToolboxViem],
  solidity: {
    version: "0.8.28",
    settings: { optimizer: { enabled: true, runs: 200 } },
  },
  networks: {
    // `npm run node -w contracts` starts this chain (chain id 31337) for local development.
    localhost: { type: "http", chainType: "generic", url: "http://127.0.0.1:8545" },
    // Any EVM testnet: set TESTNET_RPC_URL and DEPLOYER_PRIVATE_KEY (hardhat keystore or env).
    testnet: {
      type: "http",
      chainType: "generic",
      url: configVariable("TESTNET_RPC_URL"),
      accounts: [configVariable("DEPLOYER_PRIVATE_KEY")],
    },
    // A production network: set MAINNET_RPC_URL and MAINNET_DEPLOYER_PRIVATE_KEY.
    mainnet: {
      type: "http",
      chainType: "generic",
      url: configVariable("MAINNET_RPC_URL"),
      accounts: [configVariable("MAINNET_DEPLOYER_PRIVATE_KEY")],
    },
  },
});
