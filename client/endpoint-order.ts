import type { TranslateSettingsValues } from "../shared/translate";

export type FallbackEndpoint = NonNullable<TranslateSettingsValues["fallbackEndpoints"]>[number];

export type FallbackDraft = FallbackEndpoint & { rowId: number; keyVersion: number };

type Order = (FallbackDraft | null)[];

// null represents the existing endpoint. Never copy its credentials to another row.
export function loadOrder(values: Pick<TranslateSettingsValues, "fallbackEndpoints" | "primaryPosition">): Order {
  const rows: Order = (values.fallbackEndpoints ?? []).map((endpoint, rowId) => ({ ...endpoint, rowId, keyVersion: 0 }));
  rows.splice(Math.max(0, values.primaryPosition ?? 0), 0, null);
  return rows;
}

export function moveRow(rows: Order, id: number | undefined, offset: -1 | 1): Order {
  const i = rows.findIndex(row => row?.rowId === id);
  const target = i + offset;
  if (i < 0 || target < 0 || target >= rows.length) return rows;
  const next = [...rows];
  [next[i], next[target]] = [next[target], next[i]];
  return next;
}

export function saveOrder(rows: Order) {
  return {
    primaryPosition: rows.indexOf(null),
    fallbackEndpoints: rows.filter(row => row !== null).map(({ rowId, keyVersion, ...endpoint }) => endpoint),
  };
}
