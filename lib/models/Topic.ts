import mongoose, { Schema, type InferSchemaType, type Model } from "mongoose";

/** Cached topic suggestions for a discipline/interests/level input. */
const TopicSchema = new Schema({
  key: { type: String, required: true, unique: true },
  input: {
    discipline: String,
    interests: String,
    level: String,
  },
  topics: [
    {
      _id: false,
      title: String,
      description: String,
      searchQuery: String,
      paperType: String,
    },
  ],
  provider: String,
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 },
});

export type TopicDoc = InferSchemaType<typeof TopicSchema>;

export const Topic: Model<TopicDoc> = (mongoose.models.Topic as Model<TopicDoc>) ?? mongoose.model<TopicDoc>("Topic", TopicSchema);
