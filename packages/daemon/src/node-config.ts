import { NodeConfigFields } from "@remotebox/protocol/enroll";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as UserDirectories from "effect/persistence/UserDirectories";
import * as Schema from "effect/Schema";

export class NodeConfig extends Context.Service<NodeConfig, NodeConfigFields>()(
  "@remotebox/daemon/NodeConfig",
) {}

const NodeConfigJson = Schema.fromJsonString(NodeConfigFields);

export const nodeConfigPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const directories = yield* UserDirectories.UserDirectories;
  return path.join(yield* directories.config("remotebox"), "node.json");
});

export const loadNodeConfig = Effect.fn("loadNodeConfig")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* nodeConfigPath;
  if (!(yield* fs.exists(file))) return Option.none<NodeConfigFields>();
  const text = yield* fs.readFileString(file);
  return Option.some(yield* Schema.decodeEffect(NodeConfigJson)(text));
});

export const saveNodeConfig = Effect.fn("saveNodeConfig")(function* (
  config: NodeConfigFields,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* nodeConfigPath;
  const text = yield* Schema.encodeEffect(NodeConfigJson)(config);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
  // A mode only applies to a new file, so an old one is replaced, not rewritten.
  const draft = `${file}.new`;
  yield* fs.remove(draft, { force: true });
  yield* fs.writeFileString(draft, text, { mode: 0o600 });
  yield* fs.rename(draft, file);
  return file;
});

export const removeNodeConfig = Effect.fn("removeNodeConfig")(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(yield* nodeConfigPath, { force: true });
});
