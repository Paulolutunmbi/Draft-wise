import mongoose, { Schema, type Model, type Types } from "mongoose";

/** A set of papers queued together from the approved topics of one session. */
export interface BatchRecord {
  _id: Types.ObjectId;
  /** The topic the user typed on the landing page. */
  topic: string;
  /** Papers the user asked for on the landing page. */
  requested: number;
  /** One paper job per approved topic, in the order they were approved. */
  paperIds: Types.ObjectId[];
  createdAt: Date;
  updatedAt: Date;
}

const BatchSchema = new Schema(
  {
    topic: { type: String, required: true },
    requested: { type: Number, required: true },
    paperIds: { type: [Schema.Types.ObjectId], default: [] },
  },
  { timestamps: true },
);

BatchSchema.index({ createdAt: -1 });

export const Batch: Model<BatchRecord> = (mongoose.models.Batch as Model<BatchRecord>) ?? mongoose.model<BatchRecord>("Batch", BatchSchema);
