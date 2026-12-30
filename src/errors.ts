import { Schema } from "effect";

export class InputError extends Schema.TaggedError<InputError>()("InputError", {
  message: Schema.String,
  /** Nothing is wrong with the call; it can go through later. */
  wait: Schema.optionalKey(Schema.Literal(true)),
}) {}

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  kind: Schema.String,
  id: Schema.String,
  message: Schema.String,
}) {}

export class IllegalTransition extends Schema.TaggedError<IllegalTransition>()("IllegalTransition", {
  machine: Schema.Literals(["agent", "lane", "project"]),
  id: Schema.String,
  from: Schema.String,
  event: Schema.String,
  message: Schema.String,
}) {}

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export class ProcError extends Schema.TaggedError<ProcError>()("ProcError", {
  command: Schema.String,
  code: Schema.NullOr(Schema.Number),
  stderr: Schema.String,
  message: Schema.String,
}) {}

export class HerdrFailure extends Schema.TaggedError<HerdrFailure>()("HerdrFailure", {
  operation: Schema.String,
  code: Schema.NullOr(Schema.String),
  message: Schema.String,
}) {}

export class PacketCheckFailed extends Schema.TaggedError<PacketCheckFailed>()("PacketCheckFailed", {
  packet: Schema.String,
  failures: Schema.Array(Schema.String),
  message: Schema.String,
}) {}

export class GuardFailed extends Schema.TaggedError<GuardFailed>()("GuardFailed", {
  guard: Schema.String,
  message: Schema.String,
}) {}

/** `mistake`: the caller asked for something that can't be done as asked. `fault`: something around the call broke.
 * `wait`: the same call can go through later. Only a fault is worth a fleet issue. */
export type Whose = "mistake" | "fault" | "wait";
const MISTAKES: readonly string[] = ["InputError", "NotFound", "IllegalTransition", "PacketCheckFailed", "GuardFailed"];
export const whose = (error: { readonly _tag?: unknown; readonly wait?: unknown } | null | undefined): Whose =>
  error?.wait === true ? "wait" : typeof error?._tag === "string" && MISTAKES.includes(error._tag) ? "mistake" : "fault";

export type MusterError =
  | InputError
  | NotFound
  | IllegalTransition
  | StoreError
  | ProcError
  | HerdrFailure
  | PacketCheckFailed
  | GuardFailed;
