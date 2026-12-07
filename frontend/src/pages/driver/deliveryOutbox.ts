import type { Schemas } from "@/api/client";
import { createOutboxStore, decodeOutboxPayload, encodeOutboxPayload, type OutboxEntry } from "@/lib/outbox";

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

type StoredPhoto = Omit<DeliveryPhoto, "file"> & { mime: string };
type StoredDelivery = Omit<DeliveryEntry, "work"> & {
  work: { kind: "outcome"; body: DeliverySubmission["body"]; photo: StoredPhoto | null }
    | { kind: "photo"; attemptNo: number; photo: StoredPhoto };
};

export const { list: listDeliveries, add: addDelivery, update: updateDelivery, protectLegacy: protectLegacyDeliveries } =
  createOutboxStore<DeliveryEntry>("pasineh-delivery-outbox", "delivery", "orderId", {
    encode(entry) {
      if (!entry.work.photo) return encodeOutboxPayload(entry);
      const { file, ...photo } = entry.work.photo;
      return encodeOutboxPayload({ ...entry, work: { ...entry.work, photo: { ...photo, mime: file.type } } }, file);
    },
    decode(bytes) {
      const { value: entry, file } = decodeOutboxPayload<StoredDelivery>(bytes);
      const photo = entry.work.photo && { ...entry.work.photo, file: new Blob([file], { type: entry.work.photo.mime }) };
      if (entry.work.kind === "outcome") return { ...entry, work: { ...entry.work, photo } };
      if (!photo) throw new Error("Missing offline photo");
      return { ...entry, work: { ...entry.work, photo } };
    },
  });
