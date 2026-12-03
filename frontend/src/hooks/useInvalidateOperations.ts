import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";

const keys = ["products", "movements", "documents", "stock-buckets", "locations", "location", "receipts", "receipt",
  "putaway-tasks", "inspections", "positions", "balances", "stock-card", "warehouses", "pick-lists", "pick-list",
  "pick-candidates", "packing-queue", "shipments", "epcis-events", "transfer-orders", "transfer-order", "backorders",
  "replenishment-rules", "abc", "dispositions", "orders"];

export function useInvalidateOperations() {
  const queryClient = useQueryClient();
  return useCallback(() => {
    for (const key of keys) void queryClient.invalidateQueries({ queryKey: [key] });
  }, [queryClient]);
}
