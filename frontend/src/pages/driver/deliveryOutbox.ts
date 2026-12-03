import type { Schemas } from "@/api/client";
import { createOutboxStore, type OutboxEntry } from "@/lib/outbox";

export type DeliveryPhoto = {
  file: Blob;
  type: "delivery" | "damage";
  method: "handed_to_recipient" | "left_at_door" | "other";
  note?: string;
};

export type DeliverySubmission = {
  orderId: number;
  trackingCode: string;
  body: Schemas["DeliveryOutcomeRequest"];
  photo: DeliveryPhoto | null;
};

export type DeliveryEntry = OutboxEntry & {
  orderId: number;
  trackingCode: string;
  work: { kind: "outcome"; body: DeliverySubmission["body"]; photo: DeliveryPhoto | null }
    | { kind: "photo"; attemptNo: number; photo: DeliveryPhoto };
};

export const OFFLINE_SUMMARY_KEY = "pasineh-driver-pending-count";
export const { list: listDeliveries, add: addDelivery, update: updateDelivery } =
  createOutboxStore<DeliveryEntry>("pasineh-delivery-outbox", "orderId");
