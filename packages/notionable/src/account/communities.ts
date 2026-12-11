import {
  Network,
  getProviderFromNetwork,
  getProviderURLFromNetwork,
} from '@notional-finance/util';
import { BigNumber, Contract } from 'ethers';
export const GATED_VAULTS: Record<string, COMMUNITY_NAMES[]> = {};

export enum COMMUNITY_NAMES {
  DEGEN_SCORE = 'DEGEN_SCORE',
  V3_BETA_CONTEST = 'V3_BETA_CONTEST',
  L2DAO = 'L2DAO',
  CRYPTO_TESTERS = 'CRYPTO_TESTERS',
  LLAMAS = 'LLAMAS',
  CONTEST_PASS = 'CONTEST_PASS',
}

export enum BETA_ACCESS {
  PENDING = 'pending',
  CONFIRMED = 'confirmed',
  REJECTED = 'rejected',
}

export enum PARTNERS {
  DEGEN_SCORE = 'degen-score',
  CRYPTO_TESTERS = 'crypto-testers',
  L2DAO = 'l2dao',
  LLAMAS = 'llamas',
}

export interface Community {
  name: COMMUNITY_NAMES;
  displayName: string;
  address: string;
  network: Network;
  tokenId?: string;
}

export const CommunityNFTs: Community[] = [
  // {
  //   name: COMMUNITY_NAMES.DEGEN_SCORE,
  //   displayName: 'Degen Score',
  //   address: '0x0521FA0bf785AE9759C7cB3CBE7512EbF20Fbdaa',
  //   network: Network.mainnet,
  // },
  {
    name: COMMUNITY_NAMES.LLAMAS,
    displayName: 'Llama',
    address: '0xe127ce638293fa123be79c25782a5652581db234',
    network: Network.mainnet,
  },
  // {
  //   name: COMMUNITY_NAMES.V3_BETA_CONTEST,
  //   displayName: 'Notional Beta Contest',
  //   address: '0x7c2d3a5fa3b41f4e6e2086bb19372016a7533f3e',
  //   network: Network.arbitrum,
  // },
  {
    name: COMMUNITY_NAMES.CONTEST_PASS,
    displayName: 'Notional Contest Pass',
    address: '0xbBEF91111E9Db19E688B495972418D8ebC11F008',
    network: Network.arbitrum,
  },
];

// Assign a new id number to each community, used for minting contest passes
export const CommunityId: Record<COMMUNITY_NAMES, number> = {
  [COMMUNITY_NAMES.CRYPTO_TESTERS]: 1,
  [COMMUNITY_NAMES.L2DAO]: 2,
  [COMMUNITY_NAMES.LLAMAS]: 3,
  [COMMUNITY_NAMES.DEGEN_SCORE]: 4,
  [COMMUNITY_NAMES.V3_BETA_CONTEST]: 5,
  [COMMUNITY_NAMES.CONTEST_PASS]: 6,
};

interface NFTResponse {
  ownedNfts: {
    contractAddress: string;
    id: { tokenId: string };
    balance: string;
  }[];
  totalCount: number;
}

export async function checkCommunityMembership(account: string) {
  return (
    await Promise.all(
      CommunityNFTs.map(async ({ network, name, address, displayName }) => {
        const providerURL = getProviderURLFromNetwork(network, true);
        const url = `${providerURL}/getNFTs?owner=${account}&contractAddresses[]=${address}&withMetadata=false`;
        try {
          const response = await fetch(url);
          const data: NFTResponse = await response.json();
          if (data.totalCount === 0) return undefined;

          // Always returns the highest valued token id. This works for the contest NFT where the highest order
          // byte corresponds to the contest id which should be incrementing
          const tokenId = data.ownedNfts
            .map(({ id }) => BigNumber.from(id.tokenId))
            .sort((a, b) => (a.lt(b) ? -1 : 1))
            .pop();

          return { network, name, address, displayName, tokenId };
        } catch (error) {
          return undefined;
        }
      })
    )
  ).filter((m) => m !== undefined) as Community[];
}

const DEFAULT_CHAINALYSIS_ORACLE =
  '0x40c57923924b5c5c5455c48d93317139addac8fb';
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const SANCTIONS_API_TIMEOUT_MS = 5_000;

export interface SanctionsCheckOptions {
  apiUrl?: string;
  oracleAddress?: string;
}

function readEnv(name: string): string {
  if (typeof process === 'undefined' || !process.env) return '';
  return (process.env[name] || '').trim();
}

/**
 * Checks an address against an HTTPS sanctions API (`GET <base>/v1/check/<address>?only=sanctions`).
 * Fails closed (throws) on invalid/non-HTTPS URLs, embedded credentials, non-2xx responses,
 * timeouts, incomplete coverage, or unrecognized statuses.
 */
export async function checkSanctionedViaApi(
  account: string,
  apiUrl: string
): Promise<boolean> {
  let base: URL;
  try {
    base = new URL(apiUrl.trim());
  } catch {
    throw new Error('Invalid sanctions API URL');
  }
  if (base.protocol !== 'https:' || base.username || base.password) {
    throw new Error(
      'Sanctions API URL must use https without embedded credentials'
    );
  }
  const basePath = base.pathname.replace(/\/+$/, '');
  const endpoint = new URL(base.origin);
  endpoint.pathname = `${basePath}/v1/check/${encodeURIComponent(account)}`;
  endpoint.searchParams.set('only', 'sanctions');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SANCTIONS_API_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint.toString(), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Sanctions API HTTP ${res.status}`);
    const data = (await res.json()) as {
      sanctions?: { complete?: unknown; status?: unknown };
    };
    if (data?.sanctions?.complete !== true) {
      throw new Error('Sanctions API returned incomplete coverage');
    }
    const status = data.sanctions.status;
    if (status === 'SANCTIONED') return true;
    if (status === 'NONE' || status === 'UNSANCTIONED') return false;
    throw new Error('Sanctions API returned unrecognized status');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Screens an account for sanctions.
 *
 * Note: Chainalysis stopped updating its public on-chain sanctions oracle
 * (`0x40c57923924b5c5c5455c48d93317139addac8fb`) in March 2026. Pass
 * `options.apiUrl` (or set `SANCTIONS_API_URL`) to use an HTTPS sanctions API,
 * or pass `options.oracleAddress` (or `SANCTIONS_ORACLE_ADDRESS`) to point at
 * another maintained `isSanctioned(address)` contract.
 */
export async function checkSanctionedAddress(
  account: string,
  options?: SanctionsCheckOptions
): Promise<boolean> {
  const apiUrl = options?.apiUrl?.trim() || readEnv('SANCTIONS_API_URL');
  if (apiUrl) {
    return checkSanctionedViaApi(account, apiUrl);
  }
  const customOracle =
    options?.oracleAddress?.trim() || readEnv('SANCTIONS_ORACLE_ADDRESS');
  const oracleAddress =
    customOracle && EVM_ADDRESS_RE.test(customOracle)
      ? customOracle
      : DEFAULT_CHAINALYSIS_ORACLE;
  const sanctionList = new Contract(
    oracleAddress,
    ['function isSanctioned(address) view returns (bool)'],
    getProviderFromNetwork(Network.mainnet)
  );
  return sanctionList['isSanctioned'](account) as Promise<boolean>;
}
