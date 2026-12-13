// The token lifecycle under workerd, the runtime of Cloudflare Workers and CellD: minting,
// attenuation, sealing, `verify` and `verifyAsync`, authorization and revocation run inside a
// Worker (tests/workerd/worker.ts), for both root algorithms, and tokens cross between Node and
// the Worker in both directions.
import assert from "node:assert";
import { Biscuit, fromBase64, generateKeypair, toBase64 } from "../src/index.js";
import { startWorkerd, type Workerd } from "./workerd/harness.js";
import type { WorkerdAnswer, WorkerdRequest } from "./workerd/worker.js";

const AUTHORITY = 'user("alice");\nright("file1", "read");\nright("file1", "write");';
const policy = (operation: string) =>
  `resource("file1");\noperation("${operation}");\nallow if user("alice"), right("file1", "${operation}");`;

let workerd: Workerd;
let answer: WorkerdAnswer;
const nodeRoots = ([0, 1] as const).map((algorithm) => ({
  algorithm,
  root: generateKeypair(algorithm),
}));

beforeAll(async () => {
  workerd = await startWorkerd();
  const request: WorkerdRequest = {
    fromNode: nodeRoots.map(({ algorithm, root }) => ({
      algorithm,
      publicKey: toBase64(root.publicKey),
      token: Biscuit.build(root.secretKey, AUTHORITY, { algorithm })
        .attenuate('check if operation("read");', { algorithm })
        .toBase64(),
    })),
  };
  answer = (await workerd.post(request)) as WorkerdAnswer;
  assert.equal(answer.error, undefined, answer.error);
}, 60_000);

afterAll(() => workerd?.close());

test("workerd verifies Ed25519 with Web Crypto, the fast path of verifyAsync", () => {
  assert.equal(answer.webCryptoEd25519, true);
});

for (const algorithm of [0, 1] as const) {
  describe(`root algorithm ${algorithm === 0 ? "Ed25519" : "secp256r1"}`, () => {
    const report = () => {
      const found = answer.minted.find((m) => m.algorithm === algorithm);
      assert.ok(found);
      return found;
    };

    test("a token minted, attenuated and sealed in the Worker verifies there, sync and async", () => {
      const { revocationIds } = report();
      assert.equal(revocationIds.async.length, 2);
      assert.deepEqual(revocationIds.async, revocationIds.sync);
    });

    test("the Worker authorizes what the attenuation allows and denies the rest", () => {
      assert.equal(report().read, "ok");
      assert.equal(report().write, "unauthorized");
    });

    test("the Worker refuses another root key and a tampered signature", () => {
      assert.equal(report().wrongKeyAsync, "SignatureError");
      assert.equal(report().wrongKeySync, "SignatureError");
      assert.equal(report().tamperedAsync, "SignatureError");
    });

    test("the Worker sees a revoked block", () => {
      assert.equal(report().revoked, true);
    });

    test("Node verifies the Worker's token and agrees on its authorization", async () => {
      const { publicKey, token, revocationIds } = report();
      const verified = await Biscuit.fromBase64(token).verifyAsync(
        fromBase64(publicKey),
        algorithm,
      );
      assert.deepEqual(verified.revocationIds, revocationIds.async);
      assert.equal(verified.authorize(policy("read")).kind, "ok");
      assert.equal(verified.authorize(policy("write")).kind, "unauthorized");
    });

    test("the Worker verifies and authorizes Node's token", () => {
      const index = nodeRoots.findIndex((r) => r.algorithm === algorithm);
      assert.deepEqual(answer.fromNode[index], { read: "ok", write: "unauthorized" });
    });
  });
}
