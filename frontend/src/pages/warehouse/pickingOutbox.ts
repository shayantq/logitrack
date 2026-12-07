import type { Schemas } from "@/api/client";
import { createOutboxStore, type OutboxEntry } from "@/lib/outbox";

export type PickingSubmission = {
  lineId: number;
  listId: number;
  listCode: string;
  productCode: string;
  body: Schemas["PickIn"];
};
export type PickingEntry = OutboxEntry & PickingSubmission;
export const pickingOutbox = createOutboxStore<PickingEntry>("pasineh-picking-outbox", "picking", "id");
