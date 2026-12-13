// The Worker that tests/14-workerd.test.ts runs under workerd: it takes the package's source
// (bundled by the harness, as a Worker would bundle the published package) through the token
// lifecycle and answers with what it saw. Node checks the answer and the tokens it carries.
import { Biscuit, fromBase64, generateKeypair, SignatureError, toBase64 } from "../../src/index.js";

/** What the Node side sends: a token it minted, for the Worker to verify and authorize. */
export interface WorkerdRequest {
  fromNode: { algorithm: 0 | 1; publicKey: string; token: string }[];
}

export interface AlgorithmReport {
  algorithm: 0 | 1;
  /** A token minted, attenuated and sealed in the Worker, and the key that verifies it. */
  publicKey: string;
  token: string;
  revocationIds: { sync: string[]; async: string[] };
  /** `authorize` on the attenuated token: allowed for read, denied for write. */
  read: string;
  write: string;
  /** What `verifyAsync` and `verify` did with another root key. */
  wrongKeyAsync: string;
  wrongKeySync: string;
  /** `verifyAsync` on the token with one byte of the last signature flipped. */
  tamperedAsync: string;
  /** Revocation of the attenuation block. */
  revoked: boolean;
}

export interface WorkerdAnswer {
  /** Whether this runtime's Web Crypto verifies Ed25519 (the fast path of `verifyAsync`). */
  webCryptoEd25519: boolean;
  minted: AlgorithmReport[];
  /** Per token from Node: the authorization results, or the error. */
  fromNode: { read: string; write: string }[];
  error?: string;
}

const AUTHORITY = 'user("alice");\nright("file1", "read");\nright("file1", "write");';
const ATTENUATION = 'check if operation("read");';
const policy = (operation: string) =>
  `resource("file1");\noperation("${operation}");\nallow if user("alice"), right("file1", "${operation}");`;

async function outcome(run: () => unknown): Promise<string> {
  try {
    await run();
    return "accepted";
  } catch (error) {
    return error instanceof SignatureError ? "SignatureError" : String(error);
  }
}

async function hasWebCryptoEd25519(): Promise<boolean> {
  try {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const data = new Uint8Array([1, 2, 3]);
    const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, data);
    return await crypto.subtle.verify("Ed25519", pair.publicKey, signature, data);
  } catch {
    return false;
  }
}

async function mint(algorithm: 0 | 1): Promise<AlgorithmReport> {
  const root = generateKeypair(algorithm);
  const other = generateKeypair(algorithm);
  const token = Biscuit.build(root.secretKey, AUTHORITY, { algorithm })
    .attenuate(ATTENUATION, { algorithm })
    .seal();
  const text = token.toBase64();
  const verified = await Biscuit.fromBase64(text).verifyAsync(root.publicKey, algorithm);
  const tampered = token.bytes.slice();
  tampered[tampered.length - 10] ^= 1;
  return {
    algorithm,
    publicKey: toBase64(root.publicKey),
    token: text,
    revocationIds: {
      sync: Biscuit.fromBase64(text).verify(root.publicKey, algorithm).revocationIds,
      async: verified.revocationIds,
    },
    read: verified.authorize(policy("read")).kind,
    write: verified.authorize(policy("write")).kind,
    wrongKeyAsync: await outcome(() =>
      Biscuit.fromBase64(text).verifyAsync(other.publicKey, algorithm),
    ),
    wrongKeySync: await outcome(() => Biscuit.fromBase64(text).verify(other.publicKey, algorithm)),
    tamperedAsync: await outcome(() =>
      Biscuit.fromBytes(tampered).verifyAsync(root.publicKey, algorithm),
    ),
    revoked: verified.isRevoked(new Set([verified.revocationIds[1] as string])),
  };
}

async function answer(request: WorkerdRequest): Promise<WorkerdAnswer> {
  const fromNode: WorkerdAnswer["fromNode"] = [];
  for (const { algorithm, publicKey, token } of request.fromNode) {
    const verified = await Biscuit.fromBase64(token).verifyAsync(fromBase64(publicKey), algorithm);
    fromNode.push({
      read: verified.authorize(policy("read")).kind,
      write: verified.authorize(policy("write")).kind,
    });
  }
  return {
    webCryptoEd25519: await hasWebCryptoEd25519(),
    minted: [await mint(0), await mint(1)],
    fromNode,
  };
}

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      return Response.json(await answer((await request.json()) as WorkerdRequest));
    } catch (error) {
      return Response.json({ error: String((error as Error)?.stack ?? error) }, { status: 500 });
    }
  },
};
