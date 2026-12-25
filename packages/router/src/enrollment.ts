import { InvalidNodeName } from "@remotebox/protocol/enroll";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Cloudflare } from "./cloudflare.ts";
import { RouterConfig } from "./config.ts";
import { type Node, Registry } from "./registry.ts";

const MAX_DNS_LABEL = 63;
/** No vowels, so codes don't spell words, and nothing that reads like something else. */
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const CODE_LENGTH = 8;

const formatUserCode = (letters: string) =>
  `${letters.slice(0, 4)}-${letters.slice(4)}`;

/** Accepts a code typed in lower case, or without its dash. */
export const parseUserCode = (input: string) =>
  formatUserCode(input.toUpperCase().replace(/[^A-Z]/g, ""));

const textEncoder = new TextEncoder();

/** Adding machines and removing them. */
export class Enrollment extends Context.Service<Enrollment>()(
  "@remotebox/router/Enrollment",
  {
    make: Effect.gen(function* () {
      const { access, nodeHost } = yield* RouterConfig;
      const cloudflare = yield* Cloudflare;
      const registry = yield* Registry;
      const random = yield* SecureRandom.SecureRandom;
      const digest = yield* Digest.Digest;

      const hash = (text: string) =>
        digest.digestHex(Digest.sha256, textEncoder.encode(text));

      const makeUserCode = Effect.replicateEffect(
        random.intBetween(0, CODE_ALPHABET.length, { halfOpen: true }),
        CODE_LENGTH,
      ).pipe(
        Effect.map((indexes) =>
          formatUserCode(indexes.map((i) => CODE_ALPHABET.charAt(i)).join("")),
        ),
      );

      const start = Effect.fn("Enrollment.start")(function* (node: string) {
        const [label = ""] = nodeHost(node).split(".", 1);
        if (
          !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(node) ||
          label.length > MAX_DNS_LABEL
        ) {
          return yield* new InvalidNodeName({ node });
        }
        const deviceCode = Hex.encode(yield* random.randomBytes(32));
        const userCode = yield* makeUserCode;
        const deviceHash = yield* hash(deviceCode);
        yield* registry.open({ deviceHash, userCode, node });
        return { deviceCode, userCode };
      });

      const poll = Effect.fn("Enrollment.poll")(function* (deviceCode: string) {
        const deviceHash = yield* hash(deviceCode);
        const found = yield* registry.findByDevice(deviceHash);
        if (Option.isNone(found)) return { status: "closed" } as const;
        const { node, status, tunnelId } = found.value;
        if (status !== "approved") return { status: "pending" } as const;
        if (tunnelId === null) return { status: "closed" } as const;

        // Fetched before it is claimed, so a failed call to Cloudflare can be retried.
        const tunnelToken = yield* cloudflare.getTunnelToken(tunnelId);
        return (yield* registry.claimPickup(deviceHash))
          ? ({ status: "approved", node, tunnelToken, access } as const)
          : ({ status: "closed" } as const);
      });

      /**
       * Gives the node a fresh tunnel and sends its hostname there. A machine that
       * held the name before keeps the old tunnel's token, so that tunnel is deleted.
       */
      const provision = Effect.fn("Enrollment.provision")(function* (
        name: string,
        userCode: string,
      ) {
        const previous = yield* registry.findNode(name);
        const tunnelId = yield* cloudflare.createTunnel(name);
        yield* Effect.gen(function* () {
          const tokenHash = yield* hash(
            yield* cloudflare.getTunnelToken(tunnelId),
          );
          yield* cloudflare.pointDnsAtTunnel(name, tunnelId);
          yield* registry.finishApproval(userCode, {
            name,
            tunnelId,
            tokenHash,
          });
        }).pipe(
          Effect.onError(() => Effect.ignore(cloudflare.deleteTunnel(tunnelId))),
        );
        if (Option.isSome(previous)) {
          // The new machine is in place by now, so this must not report a failure.
          yield* cloudflare
            .deleteTunnel(previous.value.tunnelId)
            .pipe(
              Effect.catch((error) =>
                Effect.logError("A replaced tunnel was left behind", error),
              ),
            );
        }
      });

      /** None if someone else is already approving the code, or it isn't open. */
      const approve = Effect.fn("Enrollment.approve")(function* (
        userCode: string,
      ) {
        const claimed = yield* registry.claimApproval(userCode);
        if (Option.isNone(claimed)) return Option.none<string>();
        const { node } = claimed.value;
        yield* provision(node, userCode).pipe(
          Effect.onError(() => registry.releaseApproval(userCode)),
        );
        return Option.some(node);
      });

      const remove = Effect.fn("Enrollment.remove")(function* (node: Node) {
        yield* cloudflare.deleteDns(node.name);
        yield* cloudflare.deleteTunnel(node.tunnelId);
        yield* registry.forgetNode(node);
      });

      const leave = Effect.fn("Enrollment.leave")(function* (
        name: string,
        tunnelToken: string,
      ) {
        const node = yield* registry.findNode(name);
        // Hashed, so how long a comparison takes says nothing about the token.
        const tokenHash = yield* hash(tunnelToken);
        if (Option.isNone(node) || node.value.tokenHash !== tokenHash) {
          return false;
        }
        yield* remove(node.value);
        return true;
      });

      return { start, poll, approve, remove, leave };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
