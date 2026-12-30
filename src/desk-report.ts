import { Schema } from "effect";


/**
 * The shape of Joel's decision page: one card per decision, with its evidence both ways and one radio set per choice.
 * The Switchboard's page desk builds the page; Muster reads its items for the calls line.
 * The writing rules live in skills/muster/references/desk-report.md.
 */

export const REPORT_SCHEMA = "muster-desk-report.items.v1";
export const FEEDBACK_SCHEMA = "muster-desk-feedback.v1";

const Option = Schema.Struct({ v: Schema.String, label: Schema.String, then: Schema.String });

const Choice = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  suggest: Schema.String,
  options: Schema.Array(Option),
});

/**
 * Every choice can be deferred, and deferral is what the page pre-selects; the
 * suggestion is only labelled. Joel, 2026-12-06: "every one of these options
 * needs to have a deferral so i can defer it and not like pick a default that
 * defaults to action."
 */
export const LATER = "later";
const LATER_OPTION = { v: LATER, label: "Later", then: "Nothing happens now; the item stays open." };
export const optionsOf = (choice: { readonly options: ReadonlyArray<typeof Option.Type> }): ReadonlyArray<typeof Option.Type> =>
  choice.options.some((option) => option.v === LATER) ? choice.options : [...choice.options, LATER_OPTION];

const Rows = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  /** `[value, label, ticked]` */
  items: Schema.Array(Schema.Tuple([Schema.String, Schema.String, Schema.Boolean])),
});

const Card = Schema.Struct({
  id: Schema.String,
  extra_ids: Schema.optionalKey(Schema.Array(Schema.String)),
  group: Schema.String,
  kind: Schema.String,
  age: Schema.String,
  title: Schema.String,
  why: Schema.String,
  timeline: Schema.String,
  shows: Schema.Array(Schema.String),
  not_shows: Schema.Array(Schema.String),
  drafts: Schema.optionalKey(Schema.Array(Schema.Struct({ label: Schema.String, text: Schema.String }))),
  choices: Schema.Array(Choice),
  rows: Schema.optionalKey(Rows),
  /** `[label, link]`: only the label reaches the page. */
  refs: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.NullOr(Schema.String)]))),
});

export const DeskReport = Schema.Struct({
  schema: Schema.String,
  slug: Schema.String,
  snapshot: Schema.String,
  /** Browser-state key; bump it when the cards change so old ticks do not leak onto new questions. */
  seed: Schema.String,
  title: Schema.optionalKey(Schema.String),
  /** One plain paragraph on what is going on. */
  intro: Schema.optionalKey(Schema.String),
  /** The one card that unblocks the most, in words. */
  doFirst: Schema.optionalKey(Schema.String),
  /** Lines of the `Before you act.` box. */
  before: Schema.optionalKey(Schema.Array(Schema.String)),
  privacyNote: Schema.optionalKey(Schema.String),
  refsNote: Schema.optionalKey(Schema.String),
  footer: Schema.optionalKey(Schema.String),
  expires: Schema.optionalKey(Schema.String),
  feedbackSchema: Schema.optionalKey(Schema.String),
  groups: Schema.Array(Schema.Struct({ key: Schema.String, name: Schema.String, desc: Schema.String })),
  items: Schema.Array(Card),
});
export type DeskReport = typeof DeskReport.Type;
export type ReportCard = DeskReport["items"][number];

export const decodeReport = Schema.decodeUnknownEffect(DeskReport);
