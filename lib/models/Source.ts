import mongoose, { Schema, type InferSchemaType, type Model } from "mongoose";

/** One verified scholarly work, keyed by DOI. Shared across searches and papers. */
const SourceSchema = new Schema(
  {
    doi: { type: String, required: true, unique: true },
    titleKey: { type: String, index: true },
    record: { type: Schema.Types.Mixed, required: true },
    verifiedVia: { type: String, enum: ["crossref", "doi.org", "openalex", "user"], required: true },
    verifiedAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

export type SourceDoc = InferSchemaType<typeof SourceSchema>;

export const Source: Model<SourceDoc> = (mongoose.models.Source as Model<SourceDoc>) ?? mongoose.model<SourceDoc>("Source", SourceSchema);

/** Cached result of an aggregated search: an ordered list of verified DOIs plus their scores. */
const SearchCacheSchema = new Schema({
  key: { type: String, required: true, unique: true },
  query: String,
  results: [{ doi: String, score: Number, _id: false }],
  candidates: Number,
  warnings: [String],
  // TTL: Mongo removes entries 7 days after creation.
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 7 },
});

export type SearchCacheDoc = InferSchemaType<typeof SearchCacheSchema>;

export const SearchCache: Model<SearchCacheDoc> =
  (mongoose.models.SearchCache as Model<SearchCacheDoc>) ?? mongoose.model<SearchCacheDoc>("SearchCache", SearchCacheSchema);
